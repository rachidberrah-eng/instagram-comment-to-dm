// Berrah DM — answer keyword comments that arrived before the automation was live.
// POST { account_id, send?: boolean }  (logged-in owner)
//  send=false (default): list comments from the last 7 days that match an active automation and were never answered
//  send=true: send the opening private reply to each of them (same flow as a live comment)
import { admin, asUser, buttonMessage, cors, graph, json, matches, sendMessage, tokenFor } from "../_shared/ig.ts";

const WINDOW_MS = 7 * 864e5 - 3600e3; // Instagram allows a private reply up to 7 days after the comment

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  const { data: { user } } = await asUser(req).auth.getUser();
  if (!user) return json({ error: "not_logged_in" }, 401);
  const { account_id, send } = await req.json().catch(() => ({}));

  const db = admin();
  const { data: acc } = await db.from("dm_accounts").select("id, owner, ig_user_id, username").eq("id", account_id ?? "").maybeSingle();
  if (!acc || acc.owner !== user.id) return json({ error: "not_found" }, 404);
  const token = await tokenFor(db, acc.id);
  if (!token) return json({ error: "token_expired" }, 409);

  const { data: autos } = await db.from("dm_automations").select("*").eq("account_id", acc.id).eq("active", true).order("created_at");
  const sorted = (autos ?? []).sort((a, b) => Number(!!b.media_id) - Number(!!a.media_id));
  const { data: done } = await db.from("dm_events").select("comment_id").eq("account_id", acc.id).eq("kind", "comment");
  const answered = new Set((done ?? []).map((r) => r.comment_id));

  const since = Date.now() - WINDOW_MS;
  const found: Record<string, unknown>[] = [];
  const media = await graph(`/me/media?fields=id,caption,timestamp,permalink&limit=40`, token);
  for (const m of (media.data as any[]) ?? []) {
    let url: string | null = `/${m.id}/comments?fields=id,text,timestamp,from,username,replies{from,username}&limit=100`;
    while (url) {
      const page: any = await graph(url, token);
      for (const c of page.data ?? []) {
        const t = new Date(c.timestamp).getTime();
        const from = c.from?.id;
        if (t < since || !from || from === acc.ig_user_id || answered.has(c.id)) continue;
        // already answered by hand or by ManyChat: our account replied under it
        const repliedByUs = (c.replies?.data ?? []).some((r: any) => r.from?.id === acc.ig_user_id || r.username === acc.username);
        if (repliedByUs) continue;
        const auto = sorted.find((a) => (!a.media_id || a.media_id === m.id) && matches(c.text ?? "", a.keywords, a.match_mode));
        if (!auto) continue;
        found.push({ comment_id: c.id, text: c.text, username: c.from?.username ?? c.username, igsid: from, at: c.timestamp, media: m.permalink, automation: auto.name, auto });
      }
      const next = page.paging?.next as string | undefined;
      url = next ? next.replace(/^https:\/\/graph\.instagram\.com\/v[\d.]+/, "") : null;
    }
  }

  if (!send) return json({ count: found.length, comments: found.map(({ auto, ...rest }) => rest) });

  const results = [];
  for (const f of found) {
    const auto = f.auto as any;
    const { error: dup } = await db.from("dm_events").insert({ account_id: acc.id, automation_id: auto.id, igsid: f.igsid, comment_id: f.comment_id, kind: "comment", detail: String(f.text ?? "").slice(0, 300) });
    if (dup) continue;
    try {
      await sendMessage(acc.ig_user_id, token, { comment_id: String(f.comment_id) },
        buttonMessage(auto.opening_message, [{ type: "postback", title: auto.opening_button, payload: "OPEN:" + auto.id }]),
        auto.opening_message);
      await db.from("dm_events").insert({ account_id: acc.id, automation_id: auto.id, igsid: f.igsid, kind: "opening_sent", detail: "backfill" });
      await db.from("dm_contacts").upsert({ account_id: acc.id, igsid: f.igsid, username: f.username ?? null, last_seen: new Date().toISOString() }, { onConflict: "account_id,igsid" });
      results.push({ username: f.username, ok: true });
    } catch (e) {
      await db.from("dm_events").insert({ account_id: acc.id, automation_id: auto.id, igsid: f.igsid, kind: "error", detail: `backfill: ${e}` });
      results.push({ username: f.username, ok: false, error: String(e) });
    }
  }
  return json({ sent: results.filter((r) => r.ok).length, results });
});
