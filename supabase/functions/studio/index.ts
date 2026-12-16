// Berrah Studio — runs video jobs (background replacement) on a free Kaggle GPU.
// Flow: upload_url → browser uploads the video to Storage → start (pushes a Kaggle script) → status (polls Kaggle, returns the result URL).
import { admin, asUser, cors, json } from "../_shared/ig.ts";
import KERNEL from "./kernel.ts";
import KERNEL_GEN from "./kernel_gen.ts";

const db = admin();
const BUCKET = "studio";
const SLUG = "berrah-studio";
const DEFAULT_BG = "https://dm.berrah.app/studio/bg1.jpg";

async function setting(key: string): Promise<string> {
  const { data } = await db.from("dm_settings").select("value").eq("key", key).maybeSingle();
  return data?.value ?? "";
}

async function kaggle(path: string, init: RequestInit = {}) {
  const user = await setting("kaggle_username");
  const token = await setting("kaggle_token");
  if (!user || !token) throw new Error("no_kaggle_key");
  const url = `https://www.kaggle.com/api/v1/${path}`;
  const tries = [`Bearer ${token}`, `Basic ${btoa(`${user}:${token}`)}`];
  let last: Response | null = null;
  for (const auth of tries) {
    const r = await fetch(url, { ...init, headers: { "Content-Type": "application/json", Authorization: auth, ...(init.headers ?? {}) } });
    if (r.status !== 401 && r.status !== 403) return { r, user };
    last = r;
  }
  throw new Error(`kaggle_auth_${last?.status}: ${(await last!.text()).slice(0, 200)}`);
}

async function uploadUrl(kind: string, ext: string) {
  const { data: job, error } = await db.from("studio_jobs").insert({ kind }).select().single();
  if (error) throw error;
  const input = `in/${job.id}.${ext || "mp4"}`;
  const { data, error: e2 } = await db.storage.from(BUCKET).createSignedUploadUrl(input);
  if (e2) throw e2;
  await db.from("studio_jobs").update({ input_path: input, status: "uploading" }).eq("id", job.id);
  return { job: job.id, path: input, token: data.token };
}

async function start(jobId: string, params: Record<string, unknown>) {
  const { data: job } = await db.from("studio_jobs").select("*").eq("id", jobId).single();
  if (!job) throw new Error("job_not_found");
  const { data: inUrl, error: e1 } = await db.storage.from(BUCKET).createSignedUrl(job.input_path, 6 * 3600);
  if (e1) throw e1;
  const output = `out/${job.id}.mp4`;
  const { data: up, error: e2 } = await db.storage.from(BUCKET).createSignedUploadUrl(output, { upsert: true });
  if (e2) throw e2;
  const P = {
    input: inUrl.signedUrl,
    output: up.signedUrl,
    bg: typeof params.bg === "string" && /^https:\/\//.test(params.bg) ? params.bg : DEFAULT_BG,
    blur: Math.max(0, Math.min(20, Number(params.blur ?? 0))),
  };
  const text = KERNEL.replace("__PARAMS__", JSON.stringify(P));
  try {
    await pushKernel(text);
  } catch (e) {
    await db.from("studio_jobs").update({ status: "error", error: (e as Error).message }).eq("id", jobId);
    throw e;
  }
  await db.from("studio_jobs").update({ status: "running", output_path: output, params: P.bg === DEFAULT_BG ? { blur: P.blur } : { bg: P.bg, blur: P.blur }, updated_at: new Date().toISOString() }).eq("id", jobId);
  return { ok: true };
}

async function toEnglish(prompt: string): Promise<string> {
  if (!/[\u0600-\u06FF]/.test(prompt)) return prompt;
  const key = await setting("gemini_api_key");
  if (!key) return prompt;
  const model = (await setting("gemini_model")) || "gemini-3.5-flash-lite";
  const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-goog-api-key": key },
    body: JSON.stringify({ contents: [{ role: "user", parts: [{ text: `Rewrite this Arabic description as one detailed English prompt for a text-to-video model (scene, subject, motion, camera, lighting, style). Physics must be correct. Return only the prompt.\n\n${prompt}` }] }] }),
  });
  const j = await r.json().catch(() => ({}));
  const t = j?.candidates?.[0]?.content?.parts?.filter((p: any) => p.text && !p.thought).map((p: any) => p.text).join("").trim();
  return t || prompt;
}

async function pushKernel(text: string) {
  const user = await setting("kaggle_username");
  const { r } = await kaggle("kernels/push", {
    method: "POST",
    body: JSON.stringify({
      slug: `${user}/${SLUG}`, newTitle: "Berrah Studio", text, language: "python", kernelType: "script",
      isPrivate: true, enableGpu: true, enableTpu: false, enableInternet: true,
      datasetDataSources: [], competitionDataSources: [], kernelDataSources: [], modelDataSources: [], categoryIds: [],
    }),
  });
  const res = await r.json().catch(() => ({}));
  if (!r.ok || res.error) throw new Error(`kaggle_push: ${res.error ?? res.message ?? r.status}`);
  return res;
}

async function genStart(prompt: string, seconds: number, vertical: boolean) {
  if (!prompt.trim()) throw new Error("empty_prompt");
  const { data: job, error } = await db.from("studio_jobs").insert({ kind: "gen", status: "new" }).select().single();
  if (error) throw error;
  const output = `out/${job.id}.mp4`;
  const { data: up, error: e2 } = await db.storage.from(BUCKET).createSignedUploadUrl(output, { upsert: true });
  if (e2) throw e2;
  const en = await toEnglish(prompt);
  const frames = seconds >= 5 ? 81 : 49; // 16 fps; Wan needs 4k+1 frames
  const P = { output: up.signedUrl, prompt: en.replace(/'''/g, "'"), frames, steps: 30, vertical };
  try {
    await pushKernel(KERNEL_GEN.replace("__PARAMS__", JSON.stringify(P)));
  } catch (e) {
    await db.from("studio_jobs").update({ status: "error", error: (e as Error).message, params: { prompt, en, seconds, vertical } }).eq("id", job.id);
    throw e;
  }
  await db.from("studio_jobs").update({ status: "running", output_path: output, params: { prompt, en, seconds, vertical }, updated_at: new Date().toISOString() }).eq("id", job.id);
  return { job: job.id, prompt_en: en };
}

async function status(jobId: string) {
  const { data: job } = await db.from("studio_jobs").select("*").eq("id", jobId).single();
  if (!job) throw new Error("job_not_found");
  if (job.status === "done") {
    const { data } = await db.storage.from(BUCKET).createSignedUrl(job.output_path, 24 * 3600, { download: `berrah-studio-${job.id.slice(0, 8)}.mp4` });
    return { status: "done", url: data?.signedUrl };
  }
  if (job.status === "error") return { status: "error", error: job.error };
  const name = job.output_path?.split("/").pop();
  if (name) {
    const { data: list } = await db.storage.from(BUCKET).list("out", { search: name });
    if (list?.some((f) => f.name === name)) {
      await db.from("studio_jobs").update({ status: "done", updated_at: new Date().toISOString() }).eq("id", jobId);
      const { data } = await db.storage.from(BUCKET).createSignedUrl(job.output_path, 24 * 3600, { download: `berrah-studio-${job.id.slice(0, 8)}.mp4` });
      return { status: "done", url: data?.signedUrl };
    }
  }
  const user = await setting("kaggle_username");
  const { r } = await kaggle(`kernels/status?userName=${encodeURIComponent(user)}&kernelSlug=${SLUG}`);
  const s = await r.json().catch(() => ({}));
  const st = String(s.status ?? "unknown").toLowerCase();
  if (st.includes("error") || st.includes("cancel")) {
    await db.from("studio_jobs").update({ status: "error", error: s.failureMessage ?? st }).eq("id", jobId);
    return { status: "error", error: s.failureMessage ?? st, log: `https://www.kaggle.com/code/${user}/${SLUG}` };
  }
  return { status: st, log: `https://www.kaggle.com/code/${user}/${SLUG}` };
}

async function list() {
  const { data } = await db.from("studio_jobs").select("id, kind, status, created_at, error, params").order("created_at", { ascending: false }).limit(20);
  return data ?? [];
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  try {
    const { data: isAdmin } = await asUser(req).rpc("dm_is_admin");
    if (!isAdmin) return json({ error: "not_allowed" }, 403);
    const body = await req.json().catch(() => ({}));
    switch (body.action) {
      case "upload_url": return json(await uploadUrl(String(body.kind ?? "bg"), String(body.ext ?? "mp4").replace(/[^a-z0-9]/gi, "")));
      case "start": return json(await start(String(body.job), body.params ?? {}));
      case "gen_start": return json(await genStart(String(body.prompt ?? ""), +body.seconds || 3, body.vertical !== false));
      case "status": return json(await status(String(body.job)));
      case "list": return json({ items: await list() });
      case "ping": {
        const { r } = await kaggle("kernels/list?page=1&pageSize=1&mine=true");
        return json({ ok: r.ok, status: r.status });
      }
      default: return json({ error: "unknown_action" }, 400);
    }
  } catch (e) {
    return json({ error: (e as Error).message }, 400);
  }
});
