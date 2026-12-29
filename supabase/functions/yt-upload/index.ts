// Berrah DM — upload videos to the user's own YouTube channel.
// POST (dashboard, user JWT) { action }:
//   connect            -> Google consent URL (youtube.upload + youtube.readonly)
//   channels           -> the user's connected channels + today's quota use
//   token {channel}    -> a 1-hour access token for that channel (refresh token never leaves the server)
//   started {channel,title,privacy,bytes} -> logs the upload (quota check)  -> { upload_id }
//   finished {upload_id, video_id}        -> checks the video, records the privacy YouTube applied
//   disconnect {channel}                  -> revokes the token at Google and forgets the channel
// GET ?code&state (Google) -> stores the refresh token, then redirects back to the dashboard.
// Deploy with verify_jwt = false (the GET comes from Google); POST checks the user token itself.
import { admin, APP_URL, asUser, cors, FUNCTIONS_URL, json, randomToken } from "../_shared/ig.ts";

const db = admin();
const REDIRECT = `${FUNCTIONS_URL}/yt-upload`;
const SCOPES = ["https://www.googleapis.com/auth/youtube.upload", "https://www.googleapis.com/auth/youtube.readonly"].join(" ");
const PER_USER_DAY = 3;   // one upload costs 1,600 of the project's 10,000 daily quota units
const ALL_DAY = 6;

async function setting(key: string): Promise<string> {
  const env = Deno.env.get(key.toUpperCase());
  if (env) return env;
  const { data } = await db.from("dm_settings").select("value").eq("key", key).maybeSingle();
  return data?.value ?? "";
}

async function client() {
  const id = await setting("google_client_id"), secret = await setting("google_client_secret");
  if (!id || !secret) throw new Error("no_google_client");
  return { id, secret };
}

async function accessToken(refresh: string) {
  const { id, secret } = await client();
  const r = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    body: new URLSearchParams({ client_id: id, client_secret: secret, refresh_token: refresh, grant_type: "refresh_token" }),
  });
  const j = await r.json();
  if (!j.access_token) {
    if (j.error === "invalid_grant") throw new Error("revoked");
    throw new Error(j.error_description ?? j.error ?? "token_failed");
  }
  return { token: j.access_token as string, expires_in: j.expires_in as number };
}

const dayStart = () => { const d = new Date(); d.setUTCHours(0, 0, 0, 0); return d.toISOString(); };

async function ownChannel(owner: string, channel: string) {
  const { data } = await db.from("dm_yt_channels").select("channel_id, refresh_token, status").eq("owner", owner).eq("channel_id", channel).maybeSingle();
  if (!data || data.status !== "active") throw new Error("channel_not_connected");
  return data;
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });

  if (req.method === "POST") {
    const { data: { user } } = await asUser(req).auth.getUser();
    if (!user) return json({ error: "not_logged_in" }, 401);
    const body = await req.json().catch(() => ({}));
    try {
      switch (body.action) {
        case "connect": {
          const { id } = await client();
          const nonce = randomToken(16);
          await db.from("dm_oauth_states").delete().lt("created_at", new Date(Date.now() - 3600e3).toISOString());
          await db.from("dm_oauth_states").insert({ nonce, user_id: user.id });
          const u = new URL("https://accounts.google.com/o/oauth2/v2/auth");
          u.searchParams.set("client_id", id);
          u.searchParams.set("redirect_uri", REDIRECT);
          u.searchParams.set("response_type", "code");
          u.searchParams.set("scope", SCOPES);
          u.searchParams.set("access_type", "offline");
          u.searchParams.set("prompt", "consent select_account");
          u.searchParams.set("include_granted_scopes", "true");
          u.searchParams.set("state", nonce);
          return json({ url: u.toString() });
        }
        case "channels": {
          const { data } = await db.from("dm_yt_channels").select("channel_id, title, thumbnail, status, connected_at").eq("owner", user.id).order("connected_at");
          const { count: mine } = await db.from("dm_yt_uploads").select("id", { count: "exact", head: true }).eq("owner", user.id).gte("created_at", dayStart());
          const { data: recent } = await db.from("dm_yt_uploads").select("id, channel_id, video_id, title, privacy, privacy_after, status, created_at").eq("owner", user.id).order("created_at", { ascending: false }).limit(10);
          return json({ items: data ?? [], today: mine ?? 0, per_day: PER_USER_DAY, recent: recent ?? [], configured: !!(await setting("google_client_id")) });
        }
        case "token": {
          const ch = await ownChannel(user.id, String(body.channel));
          try {
            return json(await accessToken(ch.refresh_token));
          } catch (e) {
            if ((e as Error).message === "revoked") await db.from("dm_yt_channels").update({ status: "revoked" }).eq("channel_id", ch.channel_id);
            throw e;
          }
        }
        case "started": {
          await ownChannel(user.id, String(body.channel));
          const { data: isAdmin } = await asUser(req).rpc("dm_is_admin");
          const { count: mine } = await db.from("dm_yt_uploads").select("id", { count: "exact", head: true }).eq("owner", user.id).gte("created_at", dayStart());
          const { count: all } = await db.from("dm_yt_uploads").select("id", { count: "exact", head: true }).gte("created_at", dayStart());
          if (!isAdmin && (mine ?? 0) >= PER_USER_DAY) return json({ error: "user_quota" }, 429);
          if ((all ?? 0) >= ALL_DAY) return json({ error: "app_quota" }, 429);
          const privacy = ["private", "unlisted", "public"].includes(body.privacy) ? body.privacy : "private";
          const { data, error } = await db.from("dm_yt_uploads").insert({
            owner: user.id, channel_id: String(body.channel), title: String(body.title ?? "").slice(0, 100) || "video",
            privacy, bytes: Number(body.bytes) || null,
          }).select("id").single();
          if (error) throw error;
          return json({ upload_id: data.id });
        }
        case "finished": {
          const { data: up } = await db.from("dm_yt_uploads").select("id, channel_id").eq("id", Number(body.upload_id)).eq("owner", user.id).maybeSingle();
          if (!up) throw new Error("upload_not_found");
          const videoId = String(body.video_id ?? "");
          if (!/^[\w-]{6,20}$/.test(videoId)) {
            await db.from("dm_yt_uploads").update({ status: "failed" }).eq("id", up.id);
            return json({ ok: false });
          }
          const ch = await ownChannel(user.id, up.channel_id);
          const { token } = await accessToken(ch.refresh_token);
          const r = await fetch(`https://www.googleapis.com/youtube/v3/videos?part=status,snippet&id=${videoId}`, { headers: { Authorization: `Bearer ${token}` } });
          const j = await r.json();
          const v = j.items?.[0];
          if (!v || v.snippet?.channelId !== up.channel_id) throw new Error("video_not_on_channel");
          await db.from("dm_yt_uploads").update({ status: "done", video_id: videoId, privacy_after: v.status?.privacyStatus ?? null }).eq("id", up.id);
          return json({ ok: true, privacy: v.status?.privacyStatus, upload_status: v.status?.uploadStatus });
        }
        case "disconnect": {
          const ch = await ownChannel(user.id, String(body.channel));
          await fetch("https://oauth2.googleapis.com/revoke", { method: "POST", body: new URLSearchParams({ token: ch.refresh_token }) }).catch(() => {});
          await db.from("dm_yt_channels").delete().eq("owner", user.id).eq("channel_id", ch.channel_id);
          return json({ ok: true });
        }
        default:
          return json({ error: "unknown_action" }, 400);
      }
    } catch (e) {
      return json({ error: (e as Error).message }, 400);
    }
  }

  // ---- callback from Google ----
  const url = new URL(req.url);
  const back = (q: string) => Response.redirect(`${APP_URL}/yt.html?${q}#upload`, 302);
  const state = url.searchParams.get("state");
  const code = url.searchParams.get("code");
  if (url.searchParams.get("error")) return back("yt_error=denied");
  if (!state || !code) return back("yt_error=missing");
  const { data: st } = await db.from("dm_oauth_states").select("user_id, created_at").eq("nonce", state).maybeSingle();
  await db.from("dm_oauth_states").delete().eq("nonce", state);
  if (!st || Date.now() - new Date(st.created_at).getTime() > 3600e3) return back("yt_error=state");

  try {
    const { id, secret } = await client();
    const r = await fetch("https://oauth2.googleapis.com/token", {
      method: "POST",
      body: new URLSearchParams({ client_id: id, client_secret: secret, code, grant_type: "authorization_code", redirect_uri: REDIRECT }),
    });
    const t = await r.json();
    if (!t.access_token) throw new Error(t.error ?? "token");
    if (!String(t.scope ?? "").includes("youtube.upload")) return back("yt_error=scope");
    const me = await fetch("https://www.googleapis.com/youtube/v3/channels?part=snippet&mine=true", { headers: { Authorization: `Bearer ${t.access_token}` } }).then((x) => x.json());
    const ch = me.items?.[0];
    if (!ch) return back("yt_error=no_channel");
    const { data: existing } = await db.from("dm_yt_channels").select("owner, refresh_token").eq("channel_id", ch.id).maybeSingle();
    if (existing && existing.owner !== st.user_id) return back("yt_error=taken");
    const refresh = t.refresh_token ?? existing?.refresh_token;
    if (!refresh) return back("yt_error=no_refresh");
    const { error } = await db.from("dm_yt_channels").upsert({
      owner: st.user_id, channel_id: ch.id, title: ch.snippet?.title ?? null,
      thumbnail: ch.snippet?.thumbnails?.default?.url ?? null, refresh_token: refresh, status: "active", connected_at: new Date().toISOString(),
    }, { onConflict: "channel_id" });
    if (error) throw error;
    return back("yt_ok=1");
  } catch (e) {
    console.error("yt-upload callback", (e as Error).message);
    return back("yt_error=failed");
  }
});
