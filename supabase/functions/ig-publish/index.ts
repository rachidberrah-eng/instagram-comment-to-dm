// Berrah DM — publish and schedule Instagram Reels and Stories (Metricool-like).
import { admin, asUser, cors, GRAPH, json, tokenFor } from "../_shared/ig.ts";

const db = admin();
const BUCKET = "posts";
const isUrl = (p: unknown) => /^https:\/\//.test(String(p ?? ""));

async function cronSecret() {
  const { data } = await db.from("dm_settings").select("value").eq("key", "cron_secret").maybeSingle();
  return data?.value ?? "";
}

async function g(path: string, token: string, init: RequestInit = {}) {
  const r = await fetch(`${GRAPH}${path}`, { ...init, headers: { Authorization: `Bearer ${token}`, ...(init.headers ?? {}) } });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j?.error?.error_user_msg ?? j?.error?.message ?? `HTTP ${r.status}`);
  return j;
}

async function step(post: any) {
  const { data: acc } = await db.from("dm_accounts").select("id, ig_user_id").eq("id", post.account_id).single();
  const token = await tokenFor(db, post.account_id);
  if (!acc || !token) throw new Error("account_disconnected");
  if (!post.container_id) {
    let videoUrl = String(post.media_path);
    if (!isUrl(videoUrl)) {
      const { data: s, error } = await db.storage.from(BUCKET).createSignedUrl(post.media_path, 3 * 3600);
      if (error) throw error;
      videoUrl = s.signedUrl;
    }
    const type = post.media_type || "REELS";
    const isImage = /\.(jpe?g|png)(\?|$)/i.test(String(post.media_path));
    const body = type === "STORIES"
      ? new URLSearchParams({ media_type: "STORIES", [isImage ? "image_url" : "video_url"]: videoUrl }) // stories: image or video, no caption
      : new URLSearchParams({ media_type: type, video_url: videoUrl, caption: post.caption ?? "", share_to_feed: String(post.share_to_feed !== false) });
    const c = await g(`/${acc.ig_user_id}/media`, token, { method: "POST", body });
    await db.from("dm_posts").update({ container_id: c.id, status: "processing", updated_at: new Date().toISOString() }).eq("id", post.id);
    return "processing";
  }
  const st = await g(`/${post.container_id}?fields=status_code,status`, token);
  if (st.status_code === "ERROR" || st.status_code === "EXPIRED") throw new Error(`instagram: ${st.status ?? st.status_code}`);
  if (st.status_code !== "FINISHED") return "processing";
  const pub = await g(`/${acc.ig_user_id}/media_publish`, token, { method: "POST", body: new URLSearchParams({ creation_id: post.container_id }) });
  let permalink: string | null = null;
  try { permalink = (await g(`/${pub.id}?fields=permalink`, token)).permalink ?? null; } catch (_) { /* optional */ }
  await db.from("dm_posts").update({ status: "published", ig_media_id: pub.id, permalink, updated_at: new Date().toISOString() }).eq("id", post.id);
  if (!isUrl(post.media_path)) await db.storage.from(BUCKET).remove([post.media_path]);
  return "published";
}

async function process(onlyId?: string) {
  let q = db.from("dm_posts").select("*").in("status", ["scheduled", "processing"]).lte("scheduled_at", new Date().toISOString()).order("scheduled_at").limit(10);
  if (onlyId) q = db.from("dm_posts").select("*").eq("id", onlyId).limit(1);
  const { data: posts } = await q;
  const out: Record<string, string> = {};
  for (const p of posts ?? []) {
    try { out[p.id] = await step(p); }
    catch (e) {
      out[p.id] = "error";
      await db.from("dm_posts").update({ status: "error", error: (e as Error).message, updated_at: new Date().toISOString() }).eq("id", p.id);
    }
  }
  return out;
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  try {
    const secret = req.headers.get("x-cron-secret");
    if (secret) {
      if (secret !== (await cronSecret())) return json({ error: "bad_secret" }, 401);
      return json({ processed: await process() });
    }
    const userDb = asUser(req);
    const { data: { user } } = await userDb.auth.getUser();
    if (!user) return json({ error: "not_logged_in" }, 401);
    const body = await req.json().catch(() => ({}));
    const own = async (accountId: string) => {
      const { data } = await db.from("dm_accounts").select("id").eq("id", accountId).eq("owner", user.id).maybeSingle();
      if (!data) throw new Error("not_your_account");
    };
    switch (body.action) {
      case "upload_url": {
        await own(String(body.account_id));
        const ext = String(body.ext ?? "mp4").replace(/[^a-z0-9]/gi, "") || "mp4";
        const path = `${body.account_id}/${crypto.randomUUID()}.${ext}`;
        const { data, error } = await db.storage.from(BUCKET).createSignedUploadUrl(path);
        if (error) throw error;
        return json({ path, token: data.token });
      }
      case "create": {
        await own(String(body.account_id));
        const when = body.scheduled_at ? new Date(body.scheduled_at) : new Date();
        if (isNaN(when.getTime())) throw new Error("bad_date");
        const { data: p, error } = await db.from("dm_posts").insert({
          account_id: body.account_id, media_path: String(body.path), caption: String(body.caption ?? "").slice(0, 2200),
          media_type: body.media_type === "STORIES" ? "STORIES" : "REELS",
          share_to_feed: body.share_to_feed !== false, scheduled_at: when.toISOString(),
        }).select().single();
        if (error) throw error;
        let state = "scheduled";
        if (when.getTime() <= Date.now() + 60e3) state = (await process(p.id))[p.id] ?? "scheduled";
        return json({ id: p.id, status: state });
      }
      case "list": {
        const { data } = await userDb.from("dm_posts").select("id, account_id, media_type, caption, scheduled_at, status, permalink, error, created_at").order("scheduled_at", { ascending: false }).limit(50);
        return json({ items: data ?? [] });
      }
      case "cancel": {
        const { data: p } = await db.from("dm_posts").select("*").eq("id", String(body.id)).single();
        await own(p.account_id);
        if (p.status !== "scheduled") throw new Error("too_late");
        await db.from("dm_posts").update({ status: "canceled" }).eq("id", p.id);
        if (!isUrl(p.media_path)) await db.storage.from(BUCKET).remove([p.media_path]);
        return json({ ok: true });
      }
      case "check": {
        const { data: p } = await db.from("dm_posts").select("*").eq("id", String(body.id)).single();
        await own(p.account_id);
        if (p.status === "processing" || (p.status === "scheduled" && new Date(p.scheduled_at) <= new Date())) await process(p.id);
        const { data: q } = await db.from("dm_posts").select("id, status, permalink, error").eq("id", p.id).single();
        return json(q);
      }
      default:
        return json({ error: "unknown_action" }, 400);
    }
  } catch (e) {
    return json({ error: (e as Error).message }, 400);
  }
});

