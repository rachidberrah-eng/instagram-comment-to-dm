// Berrah DM — "Connect Facebook Page" (Facebook Login). Stores a Page access token and subscribes the Page to webhooks.
// POST (dashboard, user JWT) -> authorize URL.  GET ?code&state (Facebook) -> callback.
import { admin, APP_URL, asUser, cors, FUNCTIONS_URL, json, randomToken } from "../_shared/ig.ts";

const FB_APP_ID = Deno.env.get("FB_APP_ID") ?? "3239913212885832";
const FB = "https://graph.facebook.com/v23.0";
const REDIRECT = `${FUNCTIONS_URL}/fb-oauth`;
const SCOPES = ["pages_show_list", "pages_manage_metadata", "pages_read_engagement", "pages_read_user_content", "pages_manage_engagement", "pages_messaging"].join(",");

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  const db = admin();

  if (req.method === "POST") {
    const { data: { user } } = await asUser(req).auth.getUser();
    if (!user) return json({ error: "not_logged_in" }, 401);
    const nonce = randomToken(16);
    await db.from("dm_oauth_states").insert({ nonce, user_id: user.id });
    const u = new URL("https://www.facebook.com/v23.0/dialog/oauth");
    u.searchParams.set("client_id", FB_APP_ID);
    u.searchParams.set("redirect_uri", REDIRECT);
    u.searchParams.set("scope", SCOPES);
    u.searchParams.set("state", nonce);
    u.searchParams.set("response_type", "code");
    return json({ url: u.toString() });
  }

  const url = new URL(req.url);
  const back = (q: string) => Response.redirect(`${APP_URL}/app.html?${q}`, 302);
  const state = url.searchParams.get("state");
  const code = url.searchParams.get("code");
  if (url.searchParams.get("error")) return back("fb_error=denied");
  if (!state || !code) return back("fb_error=missing");
  const { data: st } = await db.from("dm_oauth_states").select("user_id, created_at").eq("nonce", state).maybeSingle();
  await db.from("dm_oauth_states").delete().eq("nonce", state);
  if (!st || Date.now() - new Date(st.created_at).getTime() > 3600e3) return back("fb_error=state");

  try {
    const { data: s } = await db.from("dm_settings").select("value").eq("key", "fb_app_secret").maybeSingle();
    const secret = s?.value;
    if (!secret) throw new Error("fb app secret not configured");
    const q1 = new URLSearchParams({ client_id: FB_APP_ID, redirect_uri: REDIRECT, client_secret: secret, code });
    const j1 = await (await fetch(`${FB}/oauth/access_token?${q1}`)).json();
    if (!j1.access_token) throw new Error(JSON.stringify(j1));
    const q2 = new URLSearchParams({ grant_type: "fb_exchange_token", client_id: FB_APP_ID, client_secret: secret, fb_exchange_token: j1.access_token });
    const j2 = await (await fetch(`${FB}/oauth/access_token?${q2}`)).json();
    const userToken = j2.access_token ?? j1.access_token;
    const pages = await (await fetch(`${FB}/me/accounts?fields=id,name,access_token,picture&limit=50&access_token=${encodeURIComponent(userToken)}`)).json();
    if (!pages.data?.length) return back("fb_error=no_pages");
    let n = 0;
    for (const p of pages.data) {
      const { data: existing } = await db.from("dm_accounts").select("id, owner").eq("ig_user_id", String(p.id)).maybeSingle();
      if (existing && existing.owner !== st.user_id) continue;
      const { data: acc, error } = await db.from("dm_accounts").upsert({
        ig_user_id: String(p.id), owner: st.user_id, username: p.name, platform: "facebook",
        profile_picture_url: p.picture?.data?.url ?? null, status: "active", connected_at: new Date().toISOString(),
      }, { onConflict: "ig_user_id" }).select("id").single();
      if (error) throw error;
      await db.from("dm_tokens").upsert({ account_id: acc.id, access_token: p.access_token, expires_at: null, refreshed_at: new Date().toISOString() });
      const sub = await fetch(`${FB}/${p.id}/subscribed_apps?subscribed_fields=feed,messages,messaging_postbacks&access_token=${encodeURIComponent(p.access_token)}`, { method: "POST" });
      if (!sub.ok) console.error("page subscribe failed", p.id, await sub.text());
      n++;
    }
    return back(`fb_connected=${n}`);
  } catch (e) {
    console.error("fb oauth error", e);
    return back("fb_error=exchange");
  }
});
