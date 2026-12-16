// Berrah DM — "Connect Instagram" (Instagram API with Instagram Login)
// POST (dashboard, user JWT)  -> returns the authorize URL
// GET  ?code&state (Instagram) -> exchanges the code, stores a long-lived token, subscribes webhooks
// Deploy with verify_jwt = false (the GET comes from Instagram); POST checks the user token itself.
import { admin, APP_ID, APP_URL, appSecret, asUser, cors, FUNCTIONS_URL, GRAPH, json, randomToken } from "../_shared/ig.ts";

const REDIRECT = `${FUNCTIONS_URL}/ig-oauth`;
const SCOPES = ["instagram_business_basic", "instagram_business_manage_messages", "instagram_business_manage_comments", "instagram_business_content_publish"].join(",");

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  const db = admin();

  if (req.method === "POST") {
    const { data: { user } } = await asUser(req).auth.getUser();
    if (!user) return json({ error: "not_logged_in" }, 401);

    // account limit for the plan
    const { data: prof } = await db.from("dm_profiles").select("plan").eq("user_id", user.id).maybeSingle();
    const { data: plan } = await db.from("dm_plans").select("max_accounts").eq("id", prof?.plan ?? "free").maybeSingle();
    const { count } = await db.from("dm_accounts").select("id", { count: "exact", head: true }).eq("owner", user.id).neq("status", "disconnected");
    const body = await req.json().catch(() => ({}));
    if (!body.reconnect && (count ?? 0) >= (plan?.max_accounts ?? 1)) return json({ error: "account_limit" }, 403);

    const nonce = randomToken(16);
    await db.from("dm_oauth_states").delete().lt("created_at", new Date(Date.now() - 3600e3).toISOString());
    await db.from("dm_oauth_states").insert({ nonce, user_id: user.id });
    const u = new URL("https://www.instagram.com/oauth/authorize");
    u.searchParams.set("enable_fb_login", "0");
    u.searchParams.set("force_authentication", "1");
    u.searchParams.set("client_id", APP_ID);
    u.searchParams.set("redirect_uri", REDIRECT);
    u.searchParams.set("response_type", "code");
    u.searchParams.set("scope", SCOPES);
    u.searchParams.set("state", nonce);
    return json({ url: u.toString() });
  }

  // ---- callback from Instagram ----
  const url = new URL(req.url);
  const back = (q: string) => Response.redirect(`${APP_URL}/app.html?${q}`, 302);
  const state = url.searchParams.get("state");
  const code = url.searchParams.get("code");
  if (url.searchParams.get("error")) return back("ig_error=denied");
  if (!state || !code) return back("ig_error=missing");

  const { data: st } = await db.from("dm_oauth_states").select("user_id, created_at").eq("nonce", state).maybeSingle();
  await db.from("dm_oauth_states").delete().eq("nonce", state);
  if (!st || Date.now() - new Date(st.created_at).getTime() > 3600e3) return back("ig_error=state");

  try {
    const APP_SECRET = await appSecret(db);
    if (!APP_SECRET) throw new Error("app secret not configured");
    // short-lived token
    const form = new URLSearchParams({ client_id: APP_ID, client_secret: APP_SECRET, grant_type: "authorization_code", redirect_uri: REDIRECT, code: code.replace(/#_$/, "") });
    const r1 = await fetch("https://api.instagram.com/oauth/access_token", { method: "POST", body: form });
    const j1 = await r1.json();
    const short = j1.access_token ?? j1.data?.[0]?.access_token;
    if (!short) throw new Error(JSON.stringify(j1));

    // long-lived token (60 days)
    const r2 = await fetch(`https://graph.instagram.com/access_token?grant_type=ig_exchange_token&client_secret=${encodeURIComponent(APP_SECRET)}&access_token=${encodeURIComponent(short)}`);
    const j2 = await r2.json();
    const token = j2.access_token;
    if (!token) throw new Error(JSON.stringify(j2));

    const meRes = await fetch(`${GRAPH}/me?fields=user_id,username,profile_picture_url`, { headers: { Authorization: `Bearer ${token}` } });
    const me = await meRes.json();
    if (!me.user_id) throw new Error(JSON.stringify(me));

    // an Instagram account can belong to one customer only
    const { data: existing } = await db.from("dm_accounts").select("id, owner").eq("ig_user_id", String(me.user_id)).maybeSingle();
    if (existing && existing.owner !== st.user_id) return back("ig_error=taken");

    const { data: acc, error } = await db.from("dm_accounts").upsert({
      ig_user_id: String(me.user_id), owner: st.user_id, username: me.username,
      profile_picture_url: me.profile_picture_url ?? null, status: "active", connected_at: new Date().toISOString(),
    }, { onConflict: "ig_user_id" }).select("id").single();
    if (error) throw error;

    await db.from("dm_tokens").upsert({
      account_id: acc.id, access_token: token,
      expires_at: new Date(Date.now() + (j2.expires_in ?? 5184000) * 1000).toISOString(), refreshed_at: new Date().toISOString(),
    });

    // receive comments + DMs + button taps for this account
    const sub = await fetch(`${GRAPH}/me/subscribed_apps?subscribed_fields=comments,messages,messaging_postbacks`, {
      method: "POST", headers: { Authorization: `Bearer ${token}` },
    });
    if (!sub.ok) console.error("subscribe failed", await sub.text());

    return back("connected=1");
  } catch (e) {
    console.error("oauth error", e);
    return back("ig_error=exchange");
  }
});
