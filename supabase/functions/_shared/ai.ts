// Berrah DM — AI assistant (Gemini) shared by the Instagram, Facebook and WhatsApp webhooks.
import { SupabaseClient } from "npm:@supabase/supabase-js@2";
import { norm } from "./ig.ts";

async function setting(db: SupabaseClient, key: string) {
  const { data } = await db.from("dm_settings").select("value").eq("key", key).maybeSingle();
  return (data?.value as string) ?? "";
}

export type AiResult = { reply: string; handoff: boolean };

/** Asks Gemini for a reply based on the account's knowledge base and the recent conversation. */
export async function aiAnswer(db: SupabaseClient, knowledge: string, history: { direction: string; text: string }[], question: string): Promise<AiResult> {
  const key = await setting(db, "gemini_api_key");
  if (!key) throw new Error("no_gemini_key");
  const model = (await setting(db, "gemini_model")) || "gemini-3.5-flash-lite";
  const sys = `أنت مساعد خدمة عملاء يرد على الرسائل الخاصة باسم صاحب الحساب.
قواعد صارمة:
- اكتب بالعربية الفصحى البسيطة، أو بلغة السائل إن كتب بالفرنسية أو الإنجليزية. ردود قصيرة (سطران إلى أربعة).
- اعتمد فقط على «معلومات الحساب» أدناه. لا تخترع أسعارًا أو مواعيد أو عناوين أو وعودًا غير مذكورة.
- إن لم تجد الجواب فيها، أو طلب السائل التحدث مع إنسان، أو كان الأمر شكوى أو دفعًا، فقل بلطف إن صاحب الحساب سيرد عليه قريبًا، واجعل handoff = true.
- إن كان السؤال علميًا بسيطًا في مجال الحساب فأجب باختصار وبدقة.
أعد JSON فقط بالشكل: {"reply":"...","handoff":false}

معلومات الحساب:
${knowledge || "(لا توجد معلومات بعد)"}`;
  const contents = history.slice(-10).map((m) => ({ role: m.direction === "in" ? "user" : "model", parts: [{ text: m.text.slice(0, 1000) }] }));
  contents.push({ role: "user", parts: [{ text: question.slice(0, 2000) }] });
  let lastErr = "";
  for (let attempt = 0; attempt < 2; attempt++) {
    const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-goog-api-key": key },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: sys }] },
        contents,
        generationConfig: { responseMimeType: "application/json", temperature: 0.3 },
      }),
    });
    const j = await r.json().catch(() => ({}));
    if (r.ok) {
      const text = j?.candidates?.[0]?.content?.parts?.filter((p: any) => p.text && !p.thought).map((p: any) => p.text).join("") ?? "";
      try {
        const o = JSON.parse(text);
        return { reply: String(o.reply ?? "").slice(0, 900), handoff: !!o.handoff };
      } catch { return { reply: text.slice(0, 900), handoff: false }; }
    }
    lastErr = j?.error?.message ?? `gemini_${r.status}`;
    await new Promise((res) => setTimeout(res, 1500));
  }
  throw new Error(lastErr);
}

/** Records one message; returns false when it was already stored (duplicate delivery). */
export async function saveMessage(db: SupabaseClient, m: { account_id: string; peer_id: string; direction: "in" | "out"; sender: string; text: string; mid?: string | null }) {
  const { error } = await db.from("dm_messages").insert({ ...m, text: (m.text ?? "").slice(0, 4000), mid: m.mid ?? null });
  return !error;
}

/**
 * Decides whether the AI should answer this incoming text and returns the reply to send (or null).
 * Marks the contact as needing a human when the AI hands off or a handoff keyword is used.
 */
export async function aiTurn(db: SupabaseClient, accountId: string, peerId: string, text: string): Promise<string | null> {
  const { data: cfg } = await db.from("dm_ai").select("*").eq("account_id", accountId).maybeSingle();
  if (!cfg?.enabled) return null;
  const { data: c } = await db.from("dm_contacts").select("ai_paused_until, needs_human").eq("account_id", accountId).eq("igsid", peerId).maybeSingle();
  if (c?.ai_paused_until && new Date(c.ai_paused_until) > new Date()) return null;

  const t = norm(text);
  if ((cfg.handoff_keywords ?? []).some((k: string) => norm(k) && t.includes(norm(k)))) {
    await db.from("dm_contacts").upsert({ account_id: accountId, igsid: peerId, needs_human: true, last_seen: new Date().toISOString() }, { onConflict: "account_id,igsid" });
    return "حسنًا 👍 سيرد عليك صاحب الحساب بنفسه في أقرب وقت.";
  }

  const { data: hist } = await db.from("dm_messages").select("direction, text").eq("account_id", accountId).eq("peer_id", peerId)
    .order("created_at", { ascending: false }).limit(11);
  const history = (hist ?? []).reverse().slice(0, -1); // the last one is the message being answered
  const r = await aiAnswer(db, cfg.knowledge, history, text);
  if (r.handoff) {
    await db.from("dm_contacts").upsert({ account_id: accountId, igsid: peerId, needs_human: true, last_seen: new Date().toISOString() }, { onConflict: "account_id,igsid" });
  }
  return r.reply || null;
}
