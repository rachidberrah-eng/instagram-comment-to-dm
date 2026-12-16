// Berrah DM — Instagram webhook (comments, messages, postbacks)
// Deploy with verify_jwt = false: Meta calls it directly; requests are authenticated by X-Hub-Signature-256.
import { SupabaseClient } from "npm:@supabase/supabase-js@2";
import { admin, appSecret, buttonMessage, graph, matches, sendMessage, tokenFor, verifySignature, VERIFY_TOKEN } from "../_shared/ig.ts";
import { aiTurn, saveMessage } from "../_shared/ai.ts";

type Account = { id: string; owner: string; ig_user_id: string; status: string };
type Automation = Record<string, any>;

const PAY_OPEN = "OPEN:";   // opening button  -> check follow, send link
const PAY_RECHECK = "RECHECK:"; // "I followed" button

Deno.serve(async (req) => {
  const url = new URL(req.url);

  // 1) Webhook verification handshake
  if (req.method === "GET") {
    if (url.searchParams.get("hub.mode") === "subscribe" && VERIFY_TOKEN && url.searchParams.get("hub.verify_token") === VERIFY_TOKEN) {
      return new Response(url.searchParams.get("hub.challenge") ?? "", { status: 200 });
    }
    return new Response("forbidden", { status: 403 });
  }
  if (req.method !== "POST") return new Response("method not allowed", { status: 405 });

  // 2) Authenticate the payload
  const raw = new Uint8Array(await req.arrayBuffer());
  if (!(await verifySignature(raw, req.headers.get("x-hub-signature-256"), await appSecret(admin())))) {
    return new Response("bad signature", { status: 401 });
  }

  const body = JSON.parse(new TextDecoder().decode(raw));
  const work = handle(body).catch((e) => console.error("webhook error", e));
  // answer Meta fast; keep processing in the background
  // deno-lint-ignore no-explicit-any
  (globalThis as any).EdgeRuntime?.waitUntil?.(work) ?? (await work);
  return new Response("EVENT_RECEIVED", { status: 200 });
});

async function handle(body: any) {
  if (body.object !== "instagram") return;
  const db = admin();
  for (const entry of body.entry ?? []) {
    const { data: acc } = await db.from("dm_accounts").select("id, owner, ig_user_id, status").eq("ig_user_id", String(entry.id)).maybeSingle();
    if (!acc || acc.status === "disconnected") continue;
    for (const ch of entry.changes ?? []) {
      if (ch.field === "comments") await onComment(db, acc, ch.value ?? {});
    }
    for (const m of entry.messaging ?? []) {
      if (m.message?.is_echo) { await onEcho(db, acc, m); continue; }
      if (m.postback?.payload) await onPostback(db, acc, m.sender?.id, m.postback.payload);
      else if (m.message?.quick_reply?.payload) await onPostback(db, acc, m.sender?.id, m.message.quick_reply.payload);
      else if (m.message?.text) await onDirectText(db, acc, m.sender?.id, m.message.text, m.message.mid);
    }
  }
}

// ---------------- helpers ----------------
async function log(db: SupabaseClient, account_id: string, kind: string, extra: Record<string, unknown> = {}) {
  const { error } = await db.from("dm_events").insert({ account_id, kind, ...extra });
  return !error;
}

async function touchContact(db: SupabaseClient, account_id: string, igsid: string, patch: Record<string, unknown> = {}) {
  await db.from("dm_contacts").upsert({ account_id, igsid, last_seen: new Date().toISOString(), ...patch }, { onConflict: "account_id,igsid" });
}

/** true when the owner's plan still allows this contact this month */
async function withinPlan(db: SupabaseClient, acc: Account, igsid: string) {
  const { data: prof } = await db.from("dm_profiles").select("plan, plan_expires_at").eq("user_id", acc.owner).maybeSingle();
  let plan = prof?.plan ?? "free";
  if (prof?.plan_expires_at && new Date(prof.plan_expires_at) < new Date()) plan = "free";
  const { data: p } = await db.from("dm_plans").select("monthly_contacts").eq("id", plan).maybeSingle();
  const limit = p?.monthly_contacts ?? 100;

  const since = new Date(); since.setUTCDate(1); since.setUTCHours(0, 0, 0, 0);
  const { data: accs } = await db.from("dm_accounts").select("id").eq("owner", acc.owner);
  const ids = (accs ?? []).map((a) => a.id);
  const { data: seen } = await db.from("dm_events").select("igsid").in("account_id", ids).gte("created_at", since.toISOString())
    .in("kind", ["opening_sent", "follow_prompt", "link_sent"]).not("igsid", "is", null).limit(100000);
  const set = new Set((seen ?? []).map((r) => r.igsid));
  return set.has(igsid) || set.size < limit;
}

function pick<T>(arr: T[]) { return arr[Math.floor(Math.random() * arr.length)]; }

// ---------------- comment -> public reply + private reply ----------------
async function onComment(db: SupabaseClient, acc: Account, v: any) {
  const commentId = v.id; const igsid = v.from?.id; const text = v.text ?? "";
  if (!commentId || !igsid || igsid === acc.ig_user_id) return; // ignore our own replies
  if (v.parent_id) return; // only top-level comments

  const { data: autos } = await db.from("dm_automations").select("*").eq("account_id", acc.id).eq("active", true).order("created_at");
  const mediaId = v.media?.id;
  // post-specific automations win over "all posts" ones
  const candidates = (autos ?? []).sort((a, b) => Number(!!b.media_id) - Number(!!a.media_id));
  const auto = candidates.find((a) => (!a.media_id || a.media_id === mediaId) && matches(text, a.keywords, a.match_mode));
  if (!auto) return;

  // dedupe: Meta may deliver the same comment twice
  const fresh = await log(db, acc.id, "comment", { automation_id: auto.id, igsid, comment_id: commentId, detail: text.slice(0, 300) });
  if (!fresh) return;

  if (!(await withinPlan(db, acc, igsid))) { await log(db, acc.id, "limit", { automation_id: auto.id, igsid }); return; }

  const token = await tokenFor(db, acc.id);
  if (!token) return;
  await touchContact(db, acc.id, igsid, { username: v.from?.username ?? null });

  // public reply (optional, random variant)
  if (auto.public_replies?.length) {
    try {
      await graph(`/${commentId}/replies`, token, { method: "POST", body: JSON.stringify({ message: pick(auto.public_replies) }) });
      await log(db, acc.id, "public_reply", { automation_id: auto.id, igsid });
    } catch (e) { await log(db, acc.id, "error", { automation_id: auto.id, igsid, detail: `public_reply: ${e}` }); }
  }

  // private reply with the opening button
  try {
    await sendMessage(acc.ig_user_id, token, { comment_id: commentId },
      buttonMessage(auto.opening_message, [{ type: "postback", title: auto.opening_button, payload: PAY_OPEN + auto.id }]),
      `${auto.opening_message}\n\nأرسل كلمة «${auto.keywords?.[0] ?? "رابط"}» هنا لتحصل على الرابط.`);
    await log(db, acc.id, "opening_sent", { automation_id: auto.id, igsid });
    await saveMessage(db, { account_id: acc.id, peer_id: igsid, direction: "in", sender: "user", text: `💬 تعليق: ${text}`.slice(0, 500) });
    await saveMessage(db, { account_id: acc.id, peer_id: igsid, direction: "out", sender: "auto", text: auto.opening_message });
  } catch (e) {
    await log(db, acc.id, "error", { automation_id: auto.id, igsid, detail: `private_reply: ${e}` });
  }
}

/** A message sent from the account itself. If we did not send it (no stored mid), a human replied: pause the AI 12 h. */
async function onEcho(db: SupabaseClient, acc: Account, m: any) {
  const peer = m.recipient?.id; const mid = m.message?.mid;
  if (!peer || !mid) return;
  if (m.app_id || m.message?.app_id) return; // sent through the API (our automations), not by a human
  // our own automatic sends arrive back as echoes within seconds
  const { data: ours } = await db.from("dm_messages").select("id").eq("account_id", acc.id).eq("peer_id", peer).eq("direction", "out")
    .neq("sender", "human").gte("created_at", new Date(Date.now() - 60e3).toISOString()).limit(1);
  if (ours?.length) return;
  const fresh = await saveMessage(db, { account_id: acc.id, peer_id: peer, direction: "out", sender: "human", text: m.message?.text ?? "[مرفق]", mid });
  if (fresh) await touchContact(db, acc.id, peer, { ai_paused_until: new Date(Date.now() + 12 * 3600e3).toISOString(), needs_human: false });
}

/** Sends a plain text DM and stores it in the inbox. */
async function sendText(db: SupabaseClient, acc: Account, igsid: string, text: string, sender: string) {
  const token = await tokenFor(db, acc.id);
  if (!token) return;
  const r = await sendMessage(acc.ig_user_id, token, { id: igsid }, { text });
  await saveMessage(db, { account_id: acc.id, peer_id: igsid, direction: "out", sender, text, mid: (r as any)?.message_id ?? null });
}

// ---------------- DM keyword trigger, then AI ----------------
async function onDirectText(db: SupabaseClient, acc: Account, igsid: string, text: string, mid?: string) {
  if (!igsid) return;
  if (!(await saveMessage(db, { account_id: acc.id, peer_id: igsid, direction: "in", sender: "user", text, mid }))) return; // duplicate
  await touchContact(db, acc.id, igsid);
  const { data: autos } = await db.from("dm_automations").select("*").eq("account_id", acc.id).eq("active", true).eq("dm_trigger", true);
  const auto = (autos ?? []).find((a) => a.keywords?.length && matches(text, a.keywords, a.match_mode === "any" ? "contains" : a.match_mode));
  if (!auto) {
    try {
      const reply = await aiTurn(db, acc.id, igsid, text);
      if (reply) { await sendText(db, acc, igsid, reply, "ai"); await log(db, acc.id, "ai_reply", { igsid }); }
    } catch (e) { await log(db, acc.id, "error", { igsid, detail: `ai: ${e}` }); }
    return;
  }
  if (!(await withinPlan(db, acc, igsid))) { await log(db, acc.id, "limit", { automation_id: auto.id, igsid }); return; }
  await touchContact(db, acc.id, igsid);
  await deliver(db, acc, auto, igsid);
}

// ---------------- buttons ----------------
async function onPostback(db: SupabaseClient, acc: Account, igsid: string, payload: string) {
  if (!igsid) return;
  const id = payload.startsWith(PAY_OPEN) ? payload.slice(PAY_OPEN.length) : payload.startsWith(PAY_RECHECK) ? payload.slice(PAY_RECHECK.length) : null;
  if (!id) return;
  const { data: auto } = await db.from("dm_automations").select("*").eq("id", id).eq("account_id", acc.id).maybeSingle();
  if (!auto) return;
  await touchContact(db, acc.id, igsid);
  await deliver(db, acc, auto, igsid);
}

/** Follow gate, then the link. The user tapped a button, so the 24 h messaging window is open. */
async function deliver(db: SupabaseClient, acc: Account, auto: Automation, igsid: string) {
  const token = await tokenFor(db, acc.id);
  if (!token) return;
  try {
    if (auto.require_follow) {
      let follows = await isFollower(acc, token, igsid, db);
      if (!follows) { await new Promise((r) => setTimeout(r, 2500)); follows = await isFollower(acc, token, igsid, db); }
      if (!follows) {
        await sendMessage(acc.ig_user_id, token, { id: igsid },
          buttonMessage(auto.follow_message, [{ type: "postback", title: auto.follow_button, payload: PAY_RECHECK + auto.id }]),
          auto.follow_message);
        await log(db, acc.id, "follow_prompt", { automation_id: auto.id, igsid });
        await saveMessage(db, { account_id: acc.id, peer_id: igsid, direction: "out", sender: "auto", text: auto.follow_message });
        return;
      }
    }
    if (!auto.link_url) {
      await sendMessage(acc.ig_user_id, token, { id: igsid }, { text: auto.link_message });
    } else {
      await sendMessage(acc.ig_user_id, token, { id: igsid },
        buttonMessage(auto.link_message, [{ type: "web_url", title: auto.link_button, url: auto.link_url }]),
        `${auto.link_message}\n${auto.link_url}`);
    }
    await log(db, acc.id, "link_sent", { automation_id: auto.id, igsid });
    await saveMessage(db, { account_id: acc.id, peer_id: igsid, direction: "out", sender: "auto", text: `${auto.link_message}\n${auto.link_url ?? ""}`.trim() });
  } catch (e) {
    await log(db, acc.id, "error", { automation_id: auto.id, igsid, detail: `deliver: ${e}` });
  }
}

async function isFollower(acc: Account, token: string, igsid: string, db: SupabaseClient) {
  const p = await graph(`/${igsid}?fields=username,is_user_follow_business`, token);
  const follows = p.is_user_follow_business === true;
  await touchContact(db, acc.id, igsid, { username: (p.username as string) ?? null, is_follower: follows });
  return follows;
}
