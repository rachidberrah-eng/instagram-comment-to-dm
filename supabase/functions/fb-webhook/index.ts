// Berrah DM — Facebook Page webhook: comment on a Page post -> private reply in Messenger with the link.
// Automations of the Page itself apply, plus the owner's Instagram automations that target "all posts".
import { admin, matches, VERIFY_TOKEN } from "../_shared/ig.ts";
import { aiTurn, saveMessage } from "../_shared/ai.ts";

const FB = "https://graph.facebook.com/v23.0";
const db = admin();
const enc = new TextEncoder();

async function hmacHex(secret: string, data: Uint8Array<ArrayBuffer>) {
  const key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return [...new Uint8Array(await crypto.subtle.sign("HMAC", key, data))].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function fbSecret() {
  const { data } = await db.from("dm_settings").select("value").eq("key", "fb_app_secret").maybeSingle();
  return data?.value ?? "";
}

async function fb(path: string, token: string, body: Record<string, unknown>) {
  const r = await fetch(`${FB}${path}?access_token=${encodeURIComponent(token)}`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j?.error?.message ?? `HTTP ${r.status}`);
  return j;
}

async function log(account_id: string, automation_id: string | null, kind: string, comment_id: string | null, detail = "", igsid: string | null = null) {
  await db.from("dm_events").insert({ account_id, automation_id, kind, comment_id, detail: detail.slice(0, 500), igsid });
}

async function onComment(pageId: string, v: any) {
  if (v.item !== "comment" || v.verb !== "add" || !v.comment_id) return;
  if (String(v.from?.id) === pageId) return; // our own replies
  const { data: acc } = await db.from("dm_accounts").select("id, owner, status").eq("ig_user_id", pageId).eq("platform", "facebook").maybeSingle();
  if (!acc || acc.status !== "active") return;
  // de-duplicate (Meta can resend)
  const { error: dup } = await db.from("dm_events").insert({ account_id: acc.id, kind: "comment", comment_id: v.comment_id, igsid: String(v.from?.id ?? ""), detail: String(v.message ?? "").slice(0, 300) });
  if (dup) return;

  const { data: igAccs } = await db.from("dm_accounts").select("id").eq("owner", acc.owner).neq("platform", "facebook");
  const ids = [acc.id, ...(igAccs ?? []).map((a: any) => a.id)];
  const { data: autos } = await db.from("dm_automations").select("*").in("account_id", ids).eq("active", true).order("created_at");
  const auto = (autos ?? []).find((a: any) =>
    (a.account_id === acc.id ? (!a.media_id || a.media_id === v.post_id) : !a.media_id) && matches(v.message ?? "", a.keywords, a.match_mode));
  if (!auto) return;

  const { data: tok } = await db.from("dm_tokens").select("access_token").eq("account_id", acc.id).maybeSingle();
  if (!tok) return;
  const token = tok.access_token;

  try {
    const message = auto.link_url
      ? { attachment: { type: "template", payload: { template_type: "button", text: (auto.link_message || auto.opening_message).slice(0, 640), buttons: [{ type: "web_url", url: auto.link_url, title: (auto.link_button || "فتح الرابط").slice(0, 20) }] } } }
      : { text: auto.opening_message };
    await fb(`/${pageId}/messages`, token, { recipient: { comment_id: v.comment_id }, message });
    await log(acc.id, auto.id, "link_sent", v.comment_id, "facebook", String(v.from?.id ?? ""));
  } catch (e) {
    await log(acc.id, auto.id, "error", v.comment_id, `private reply: ${(e as Error).message}`);
  }
  if (auto.public_replies?.length) {
    const txt = auto.public_replies[Math.floor(Math.random() * auto.public_replies.length)];
    try {
      await fb(`/${v.comment_id}/comments`, token, { message: txt });
      await log(acc.id, auto.id, "public_reply", v.comment_id, "facebook");
    } catch (e) {
      await log(acc.id, auto.id, "error", v.comment_id, `public reply: ${(e as Error).message}`);
    }
  }
}

// ---------- Messenger DMs: inbox + AI ----------
async function onMessage(pageId: string, m: any) {
  const { data: acc } = await db.from("dm_accounts").select("id, status").eq("ig_user_id", pageId).eq("platform", "facebook").maybeSingle();
  if (!acc || acc.status !== "active") return;
  if (m.message?.is_echo) {
    if (m.message?.app_id) return; // sent by our API
    const peer = String(m.recipient?.id ?? "");
    const fresh = await saveMessage(db, { account_id: acc.id, peer_id: peer, direction: "out", sender: "human", text: m.message?.text ?? "[مرفق]", mid: m.message?.mid });
    if (fresh) await db.from("dm_contacts").upsert({ account_id: acc.id, igsid: peer, ai_paused_until: new Date(Date.now() + 12 * 3600e3).toISOString(), needs_human: false, last_seen: new Date().toISOString() }, { onConflict: "account_id,igsid" });
    return;
  }
  const psid = String(m.sender?.id ?? ""); const text = m.message?.text;
  if (!psid || !text) return;
  if (!(await saveMessage(db, { account_id: acc.id, peer_id: psid, direction: "in", sender: "user", text, mid: m.message?.mid }))) return;
  await db.from("dm_contacts").upsert({ account_id: acc.id, igsid: psid, last_seen: new Date().toISOString() }, { onConflict: "account_id,igsid" });
  try {
    const reply = await aiTurn(db, acc.id, psid, text);
    if (!reply) return;
    const { data: tok } = await db.from("dm_tokens").select("access_token").eq("account_id", acc.id).maybeSingle();
    if (!tok) return;
    const r = await fb(`/${pageId}/messages`, tok.access_token, { recipient: { id: psid }, messaging_type: "RESPONSE", message: { text: reply } });
    await saveMessage(db, { account_id: acc.id, peer_id: psid, direction: "out", sender: "ai", text: reply, mid: r?.message_id ?? null });
    await log(acc.id, null, "ai_reply", null, "facebook", psid);
  } catch (e) {
    await log(acc.id, null, "error", null, `ai: ${(e as Error).message}`, psid);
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
  const secret = await fbSecret();
  const sig = req.headers.get("x-hub-signature-256") ?? "";
  if (!secret || sig !== `sha256=${await hmacHex(secret, raw)}`) return new Response("bad signature", { status: 401 });
  const body = JSON.parse(new TextDecoder().decode(raw));
  if (body.object !== "page") return new Response("ok");
  for (const entry of body.entry ?? []) {
    for (const ch of entry.changes ?? []) {
      if (ch.field === "feed") {
        try { await onComment(String(entry.id), ch.value); } catch (e) { console.error("fb comment", e); }
      }
    }
    for (const m of entry.messaging ?? []) {
      try { await onMessage(String(entry.id), m); } catch (e) { console.error("fb message", e); }
    }
  }
  return new Response("ok");
});
