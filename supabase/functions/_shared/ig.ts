// Shared helpers for Berrah DM edge functions (Deno)
import { createClient, SupabaseClient } from "npm:@supabase/supabase-js@2";

export const GRAPH = `https://graph.instagram.com/${Deno.env.get("IG_GRAPH_VERSION") ?? "v23.0"}`;
export const APP_ID = Deno.env.get("IG_APP_ID") ?? "2173416863203813"; // public Instagram app id (CommentBot-IG)
export const APP_SECRET = Deno.env.get("IG_APP_SECRET") ?? "";
// Not a secret: it only proves the webhook URL belongs to us. Payloads are authenticated by the app-secret signature.
export const VERIFY_TOKEN = Deno.env.get("IG_VERIFY_TOKEN") ?? "berrah-dm-webhook";
export const APP_URL = (Deno.env.get("APP_URL") ?? "https://dm.berrah.app").replace(/\/$/, "");
export const FUNCTIONS_URL = `${Deno.env.get("SUPABASE_URL")}/functions/v1`;

export function admin(): SupabaseClient {
  return createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, {
    auth: { persistSession: false },
  });
}

/** Supabase client acting as the logged-in dashboard user (RLS applies). */
export function asUser(req: Request): SupabaseClient {
  return createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_ANON_KEY")!, {
    auth: { persistSession: false },
    global: { headers: { Authorization: req.headers.get("Authorization") ?? "" } },
  });
}

export const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
};

export function json(data: unknown, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { ...cors, "Content-Type": "application/json; charset=utf-8" },
  });
}

// ---------------- crypto ----------------
const enc = new TextEncoder();

async function hmacHex(secret: string, data: Uint8Array<ArrayBuffer>): Promise<string> {
  const key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", key, data));
  return [...sig].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function safeEqual(a: string, b: string) {
  if (a.length !== b.length) return false;
  let r = 0;
  for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return r === 0;
}

let cachedSecret = "";
/** Instagram app secret: from the IG_APP_SECRET env var, or saved by the admin in dm_settings. */
export async function appSecret(db: SupabaseClient): Promise<string> {
  if (APP_SECRET) return APP_SECRET;
  if (cachedSecret) return cachedSecret;
  const { data } = await db.from("dm_settings").select("value").eq("key", "ig_app_secret").maybeSingle();
  cachedSecret = data?.value ?? "";
  return cachedSecret;
}

/** Verifies Meta's X-Hub-Signature-256 header against the raw body. */
export async function verifySignature(raw: Uint8Array<ArrayBuffer>, header: string | null, secret: string) {
  if (!secret || !header?.startsWith("sha256=")) return false;
  return safeEqual(header.slice(7), await hmacHex(secret, raw));
}

/** Parses a Meta signed_request (data deletion / deauthorize callbacks). */
export async function parseSignedRequest(sr: string, secret: string): Promise<Record<string, unknown> | null> {
  if (!secret) return null;
  const [sigB64, payloadB64] = sr.split(".");
  if (!sigB64 || !payloadB64) return null;
  const b64 = (s: string) => s.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((s.length + 3) % 4);
  const sig = [...atob(b64(sigB64))].map((c) => c.charCodeAt(0).toString(16).padStart(2, "0")).join("");
  if (!safeEqual(sig, await hmacHex(secret, enc.encode(payloadB64)))) return null;
  return JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(b64(payloadB64)), (c) => c.charCodeAt(0))));
}

export function randomToken(n = 24) {
  return [...crypto.getRandomValues(new Uint8Array(n))].map((b) => b.toString(16).padStart(2, "0")).join("");
}

// ---------------- Graph API ----------------
export async function graph(path: string, token: string, init: RequestInit = {}) {
  const res = await fetch(`${GRAPH}${path}`, {
    ...init,
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", ...(init.headers ?? {}) },
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const msg = (data as { error?: { message?: string } })?.error?.message ?? `HTTP ${res.status}`;
    throw new Error(msg);
  }
  return data as Record<string, unknown>;
}

export type Button =
  | { type: "postback"; title: string; payload: string }
  | { type: "web_url"; title: string; url: string };

export function buttonMessage(text: string, buttons: Button[]) {
  return {
    attachment: {
      type: "template",
      payload: { template_type: "button", text: text.slice(0, 640), buttons: buttons.map((b) => ({ ...b, title: b.title.slice(0, 20) })) },
    },
  };
}

/** Sends a DM. recipient = {id: IGSID} or {comment_id} (private reply). Falls back to plain text. */
export async function sendMessage(igUserId: string, token: string, recipient: Record<string, string>, message: unknown, fallbackText?: string) {
  try {
    return await graph(`/${igUserId}/messages`, token, { method: "POST", body: JSON.stringify({ recipient, message }) });
  } catch (e) {
    if (!fallbackText) throw e;
    return await graph(`/${igUserId}/messages`, token, { method: "POST", body: JSON.stringify({ recipient, message: { text: fallbackText } }) });
  }
}

/** Returns a valid token for an account, refreshing it when it expires in less than 7 days. */
export async function tokenFor(db: SupabaseClient, accountId: string): Promise<string | null> {
  const { data } = await db.from("dm_tokens").select("access_token, expires_at").eq("account_id", accountId).maybeSingle();
  if (!data) return null;
  const left = data.expires_at ? new Date(data.expires_at).getTime() - Date.now() : Infinity;
  if (left < 7 * 864e5 && left > 0) {
    try {
      const r = await fetch(`https://graph.instagram.com/refresh_access_token?grant_type=ig_refresh_token&access_token=${encodeURIComponent(data.access_token)}`);
      const j = await r.json();
      if (j.access_token) {
        await db.from("dm_tokens").update({
          access_token: j.access_token,
          expires_at: new Date(Date.now() + (j.expires_in ?? 5184000) * 1000).toISOString(),
          refreshed_at: new Date().toISOString(),
        }).eq("account_id", accountId);
        return j.access_token;
      }
    } catch (_) { /* keep old token */ }
  }
  if (left <= 0) {
    await db.from("dm_accounts").update({ status: "expired" }).eq("id", accountId);
    return null;
  }
  return data.access_token;
}

/** Normalizes Arabic/Latin text for keyword matching (case, diacritics, alef/ya/ta marbuta forms, tatweel). */
export function norm(s: string) {
  return (s ?? "").toLowerCase().normalize("NFKD")
    .replace(/[\u064B-\u0670\u065F\u0640]/g, "")
    .replace(/[\u0625\u0623\u0622\u0671]/g, "\u0627")
    .replace(/\u0649/g, "\u064A")
    .replace(/\u0629/g, "\u0647")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/\s+/g, " ").trim();
}

export function matches(text: string, keywords: string[], mode: string) {
  if (mode === "any" || !keywords?.length) return true;
  const t = norm(text);
  return keywords.some((k) => {
    const kk = norm(k);
    if (!kk) return false;
    return mode === "exact" ? t === kk : t.includes(kk);
  });
}
