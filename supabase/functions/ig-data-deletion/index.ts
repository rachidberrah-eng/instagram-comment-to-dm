// Berrah DM — Meta "Deauthorize" and "Data Deletion Request" callbacks (required for App Review)
// Deploy with verify_jwt = false. Meta POSTs form data with signed_request.
//   ?type=deauth  -> the Instagram user removed the app: disconnect
//   (default)     -> delete the account's data and return a status URL + confirmation code
import { admin, APP_URL, appSecret, json, parseSignedRequest, randomToken } from "../_shared/ig.ts";

Deno.serve(async (req) => {
  if (req.method !== "POST") return new Response("method not allowed", { status: 405 });
  const form = await req.formData().catch(() => null);
  const db = admin();
  const payload = await parseSignedRequest(String(form?.get("signed_request") ?? ""), await appSecret(db));
  if (!payload?.user_id) return json({ error: "invalid signed_request" }, 400);

  const igId = String(payload.user_id);
  const { data: acc } = await db.from("dm_accounts").select("id").eq("ig_user_id", igId).maybeSingle();
  const type = new URL(req.url).searchParams.get("type");

  if (acc) {
    if (type === "deauth") {
      await db.from("dm_tokens").delete().eq("account_id", acc.id);
      await db.from("dm_accounts").update({ status: "disconnected" }).eq("id", acc.id);
    } else {
      await db.from("dm_accounts").delete().eq("id", acc.id); // cascades to tokens, automations, contacts, events
    }
  }
  if (type === "deauth") return json({ ok: true });
  const code = randomToken(8);
  return json({ url: `${APP_URL}/deletion.html?code=${code}`, confirmation_code: code });
});
