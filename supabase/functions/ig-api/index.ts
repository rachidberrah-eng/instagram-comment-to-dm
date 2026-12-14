// Berrah DM — dashboard API (requires the logged-in user's JWT)
// { action: "media", account_id }       -> recent posts/reels to attach an automation to
// { action: "disconnect", account_id }  -> unsubscribe webhooks and forget the token
import { admin, asUser, cors, graph, json, tokenFor } from "../_shared/ig.ts";

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  const { data: { user } } = await asUser(req).auth.getUser();
  if (!user) return json({ error: "not_logged_in" }, 401);

  const { action, account_id } = await req.json().catch(() => ({}));
  const db = admin();
  const { data: acc } = await db.from("dm_accounts").select("id, owner, ig_user_id").eq("id", account_id ?? "").maybeSingle();
  if (!acc || acc.owner !== user.id) return json({ error: "not_found" }, 404);

  const token = await tokenFor(db, acc.id);
  if (!token) return json({ error: "token_expired" }, 409);

  try {
    if (action === "media") {
      const r = await graph(`/me/media?fields=id,caption,media_type,media_product_type,media_url,thumbnail_url,permalink,timestamp&limit=30`, token);
      return json({ media: r.data ?? [] });
    }
    if (action === "disconnect") {
      await fetch(`https://graph.instagram.com/me/subscribed_apps`, { method: "DELETE", headers: { Authorization: `Bearer ${token}` } }).catch(() => {});
      await db.from("dm_tokens").delete().eq("account_id", acc.id);
      await db.from("dm_accounts").update({ status: "disconnected" }).eq("id", acc.id);
      return json({ ok: true });
    }
    return json({ error: "unknown_action" }, 400);
  } catch (e) {
    return json({ error: String(e) }, 502);
  }
});
