// Berrah DM — unified inbox actions for the dashboard (JWT required).
// send: manual reply (Instagram / Facebook) · ai_test: try the assistant without sending · resolve: clear "needs a human"
import { admin, asUser, cors, json, sendMessage, tokenFor } from "../_shared/ig.ts";
import { aiAnswer, saveMessage } from "../_shared/ai.ts";

const db = admin();

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  const { data: { user } } = await asUser(req).auth.getUser();
  if (!user) return json({ error: "unauthorized" }, 401);
  const body = await req.json().catch(() => ({}));
  const { action, account_id, peer_id } = body;

  // connect a WhatsApp Business number (Cloud API): phone number id + WABA id + permanent token
  if (action === "wa_connect") {
    const pid = String(body.phone_number_id ?? "").trim(), waba = String(body.waba_id ?? "").trim(), token = String(body.token ?? "").trim();
    if (!/^\d{6,}$/.test(pid) || !/^\d{6,}$/.test(waba) || token.length < 20) return json({ error: "bad_input" }, 400);
    const r = await fetch(`https://graph.facebook.com/v23.0/${pid}?fields=display_phone_number,verified_name`, { headers: { Authorization: `Bearer ${token}` } });
    const info = await r.json();
    if (!r.ok) return json({ error: info?.error?.message ?? "check_failed" }, 400);
    const sub = await fetch(`https://graph.facebook.com/v23.0/${waba}/subscribed_apps`, { method: "POST", headers: { Authorization: `Bearer ${token}` } });
    if (!sub.ok) { const j = await sub.json().catch(() => ({})); return json({ error: "subscribe: " + (j?.error?.message ?? sub.status) }, 400); }
    const { data: taken } = await db.from("dm_accounts").select("owner").eq("ig_user_id", pid).maybeSingle();
    if (taken && taken.owner !== user.id) return json({ error: "taken" }, 400);
    const { data: acc, error } = await db.from("dm_accounts").upsert({ owner: user.id, ig_user_id: pid, platform: "whatsapp", username: `${info.verified_name ?? ""} ${info.display_phone_number ?? ""}`.trim(), status: "active" }, { onConflict: "ig_user_id" }).select("id").single();
    if (error) return json({ error: error.message }, 400);
    await db.from("dm_tokens").upsert({ account_id: acc.id, access_token: token, expires_at: null, refreshed_at: new Date().toISOString() });
    return json({ ok: true, name: info.verified_name, number: info.display_phone_number });
  }

  const { data: acc } = await db.from("dm_accounts").select("id, owner, ig_user_id, platform, status").eq("id", account_id).maybeSingle();
  if (!acc || acc.owner !== user.id) return json({ error: "not_found" }, 404);

  try {
    if (action === "send") {
      const text = String(body.text ?? "").trim().slice(0, 1000);
      if (!text || !peer_id) return json({ error: "empty" }, 400);
      let mid: string | null = null;
      if (acc.platform === "whatsapp") {
        const { data: tok } = await db.from("dm_tokens").select("access_token").eq("account_id", acc.id).maybeSingle();
        if (!tok) return json({ error: "no_token" }, 400);
        const r = await fetch(`https://graph.facebook.com/v23.0/${acc.ig_user_id}/messages`, { method: "POST", headers: { Authorization: `Bearer ${tok.access_token}`, "Content-Type": "application/json" }, body: JSON.stringify({ messaging_product: "whatsapp", to: peer_id, type: "text", text: { body: text } }) });
        const j = await r.json();
        if (!r.ok) throw new Error(j?.error?.message ?? `HTTP ${r.status}`);
        mid = j?.messages?.[0]?.id ?? null;
      } else if (acc.platform === "facebook") {
        const { data: tok } = await db.from("dm_tokens").select("access_token").eq("account_id", acc.id).maybeSingle();
        if (!tok) return json({ error: "no_token" }, 400);
        const r = await fetch(`https://graph.facebook.com/v23.0/${acc.ig_user_id}/messages?access_token=${encodeURIComponent(tok.access_token)}`, {
          method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ recipient: { id: peer_id }, messaging_type: "RESPONSE", message: { text } }),
        });
        const j = await r.json();
        if (!r.ok) throw new Error(j?.error?.message ?? `HTTP ${r.status}`);
        mid = j.message_id ?? null;
      } else {
        const token = await tokenFor(db, acc.id);
        if (!token) return json({ error: "no_token" }, 400);
        const r = await sendMessage(acc.ig_user_id, token, { id: peer_id }, { text });
        mid = (r as any)?.message_id ?? null;
      }
      await saveMessage(db, { account_id: acc.id, peer_id, direction: "out", sender: "human", text, mid });
      // a human answered: pause the assistant 12 h for this person
      await db.from("dm_contacts").upsert({ account_id: acc.id, igsid: peer_id, needs_human: false, ai_paused_until: new Date(Date.now() + 12 * 3600e3).toISOString(), last_seen: new Date().toISOString() }, { onConflict: "account_id,igsid" });
      return json({ ok: true });
    }

    if (action === "ai_test") {
      const { data: cfg } = await db.from("dm_ai").select("knowledge").eq("account_id", acc.id).maybeSingle();
      const r = await aiAnswer(db, body.knowledge ?? cfg?.knowledge ?? "", [], String(body.question ?? "").slice(0, 1000));
      return json(r);
    }

    if (action === "resolve") {
      await db.from("dm_contacts").update({ needs_human: false }).eq("account_id", acc.id).eq("igsid", peer_id);
      return json({ ok: true });
    }

    if (action === "resume_ai") {
      await db.from("dm_contacts").update({ ai_paused_until: null }).eq("account_id", acc.id).eq("igsid", peer_id);
      return json({ ok: true });
    }

    return json({ error: "unknown_action" }, 400);
  } catch (e) {
    const msg = (e as Error).message;
    // Meta allows free replies only within 24 h of the person's last message
    const outside = /24|window|outside.*allowed|2534022|10\b/i.test(msg);
    return json({ error: outside ? "window_closed" : msg }, 400);
  }
});
