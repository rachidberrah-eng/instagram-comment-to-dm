// Berrah DM — WhatsApp Cloud API webhook: incoming messages -> inbox + keyword automations + AI reply.
// verify_jwt = false (Meta calls it). Payloads are signed with the Meta app secret (fb_app_secret).
import { admin, matches, VERIFY_TOKEN } from "../_shared/ig.ts";
import { aiTurn, saveMessage } from "../_shared/ai.ts";

const WA = "https://graph.facebook.com/v23.0";
const db = admin();
const enc = new TextEncoder();

async function hmacHex(secret: string, data: Uint8Array<ArrayBuffer>) {
  const key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return [...new Uint8Array(await crypto.subtle.sign("HMAC", key, data))].map((b) => b.toString(16).padStart(2, "0")).join("");
}
async function secret() {
  const { data } = await db.from("dm_settings").select("value").eq("key", "fb_app_secret").maybeSingle();
  return data?.value ?? "";
}

async function waSend(phoneNumberId: string, token: string, to: string, text: string) {
  const r = await fetch(`${WA}/${phoneNumberId}/messages`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ messaging_product: "whatsapp", to, type: "text", text: { body: text, preview_url: true } }),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j?.error?.message ?? `HTTP ${r.status}`);
  return j?.messages?.[0]?.id as string | undefined;
}

async function onMessage(phoneNumberId: string, msg: any, contactName?: string) {
  const { data: acc } = await db.from("dm_accounts").select("id, status").eq("ig_user_id", phoneNumberId).eq("platform", "whatsapp").maybeSingle();
  if (!acc || acc.status !== "active") return;
  const from = String(msg.from ?? "");
  const text = msg.type === "text" ? msg.text?.body : msg.type === "button" ? msg.button?.text : msg.type === "interactive" ? (msg.interactive?.button_reply?.title ?? msg.interactive?.list_reply?.title) : null;
  if (!from) return;
  if (!(await saveMessage(db, { account_id: acc.id, peer_id: from, direction: "in", sender: "user", text: text ?? `[${msg.type}]`, mid: msg.id }))) return;
  await db.from("dm_contacts").upsert({ account_id: acc.id, igsid: from, username: contactName ?? null, last_seen: new Date().toISOString() }, { onConflict: "account_id,igsid" });
  if (!text) return;

  const { data: tok } = await db.from("dm_tokens").select("access_token").eq("account_id", acc.id).maybeSingle();
  if (!tok) return;

  // keyword automations of this owner (same keywords as Instagram), else the AI assistant
  const { data: owner } = await db.from("dm_accounts").select("owner").eq("id", acc.id).single();
  const { data: accs } = await db.from("dm_accounts").select("id").eq("owner", owner!.owner);
  const { data: autos } = await db.from("dm_automations").select("*").in("account_id", (accs ?? []).map((a: any) => a.id)).eq("active", true).eq("dm_trigger", true);
  const auto = (autos ?? []).find((a: any) => a.keywords?.length && matches(text, a.keywords, a.match_mode === "any" ? "contains" : a.match_mode));
  try {
    let reply: string | null = null; let sender = "ai";
    if (auto) { reply = `${auto.link_message}${auto.link_url ? "\n" + auto.link_url : ""}`; sender = "auto"; }
    else reply = await aiTurn(db, acc.id, from, text);
    if (!reply) return;
    const mid = await waSend(phoneNumberId, tok.access_token, from, reply);
    await saveMessage(db, { account_id: acc.id, peer_id: from, direction: "out", sender, text: reply, mid: mid ?? null });
    await db.from("dm_events").insert({ account_id: acc.id, automation_id: auto?.id ?? null, kind: auto ? "link_sent" : "ai_reply", igsid: from, detail: "whatsapp" });
  } catch (e) {
    await db.from("dm_events").insert({ account_id: acc.id, kind: "error", igsid: from, detail: `whatsapp: ${(e as Error).message}`.slice(0, 500) });
  }
}

Deno.serve(async (req) => {
  const url = new URL(req.url);
  if (req.method === "GET") {
    if (url.searchParams.get("hub.mode") === "subscribe" && url.searchParams.get("hub.verify_token") === VERIFY_TOKEN) {
      return new Response(url.searchParams.get("hub.challenge") ?? "", { status: 200 });
    }
    return new Response("forbidden", { status: 403 });
  }
  const raw = new Uint8Array(await req.arrayBuffer());
  const s = await secret();
  if (!s || (req.headers.get("x-hub-signature-256") ?? "") !== `sha256=${await hmacHex(s, raw)}`) return new Response("bad signature", { status: 401 });
  const body = JSON.parse(new TextDecoder().decode(raw));
  if (body.object !== "whatsapp_business_account") return new Response("ok");
  const work = (async () => {
    for (const entry of body.entry ?? []) {
      for (const ch of entry.changes ?? []) {
        const v = ch.value ?? {};
        const pid = String(v.metadata?.phone_number_id ?? "");
        const names = Object.fromEntries((v.contacts ?? []).map((c: any) => [c.wa_id, c.profile?.name]));
        for (const m of v.messages ?? []) {
          try { await onMessage(pid, m, names[m.from]); } catch (e) { console.error("wa message", e); }
        }
      }
    }
  })();
  // deno-lint-ignore no-explicit-any
  (globalThis as any).EdgeRuntime?.waitUntil?.(work) ?? (await work);
  return new Response("ok");
});
