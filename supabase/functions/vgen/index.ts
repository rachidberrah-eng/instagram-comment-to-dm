// Berrah DM — AI video studio (credits + fal.ai).
// One idea → Gemini plans short shots → each shot rendered on fal.ai → merged into one video.
// Every render takes credits first and gives them back if the render fails.
// User actions (JWT): plan, save, render, status, merge.
import { admin, asUser, cors, json } from "../_shared/ig.ts";

const db = admin();
const FAL_QUEUE = "https://queue.fal.run";
const MERGE_ENDPOINT = "fal-ai/ffmpeg-api/merge-videos";
const MERGE_COST = 1;

async function setting(key: string) {
  const { data } = await db.from("dm_settings").select("value").eq("key", key).maybeSingle();
  return (data?.value as string) ?? "";
}

async function falKey() {
  const k = await setting("fal_key");
  if (!k) throw new Error("no_fal_key");
  return k;
}

async function falSubmit(endpoint: string, input: Record<string, unknown>) {
  const r = await fetch(`${FAL_QUEUE}/${endpoint}`, {
    method: "POST",
    headers: { Authorization: `Key ${await falKey()}`, "Content-Type": "application/json" },
    body: JSON.stringify(input),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || !j.request_id) throw new Error(j?.detail ? JSON.stringify(j.detail).slice(0, 300) : `fal_${r.status}`);
  return { req: j.request_id as string, status_url: j.status_url as string, response_url: j.response_url as string };
}

// returns {state: 'running'|'done'|'failed', url?, error?}
async function falCheck(job: { status_url: string; response_url: string }) {
  const key = await falKey();
  const s = await fetch(job.status_url, { headers: { Authorization: `Key ${key}` } });
  const sj = await s.json().catch(() => ({}));
  if (!s.ok && s.status !== 202) return { state: "failed", error: `status_${s.status}` };
  if (sj.status !== "COMPLETED") return { state: "running" };
  const r = await fetch(job.response_url, { headers: { Authorization: `Key ${key}` } });
  const rj = await r.json().catch(() => ({}));
  const url = rj?.video?.url;
  if (!r.ok || !url) return { state: "failed", error: (rj?.detail ? JSON.stringify(rj.detail) : `result_${r.status}`).slice(0, 300) };
  return { state: "done", url };
}

async function credit(uid: string, amount: number, why: string, ref: string) {
  const { data, error } = await db.rpc("dm_credit_add", { uid, amount, why, refid: ref });
  if (error) throw new Error(/not_enough_credits/.test(error.message) ? "not_enough_credits" : error.message);
  return data as number;
}

const shotCost = (m: any, sec: number) => Math.max(1, Math.ceil(Number(m.credits_per_sec) * sec));
const STYLE = "Cinematic, photorealistic or premium 3D as described, soft golden light, smooth slow camera motion, consistent characters and wardrobe, no text, no subtitles, no watermark.";

async function planShots(idea: string, n: number, durations: number[], aspect: string, hasRef = false) {
  const key = await setting("gemini_api_key");
  if (!key) throw new Error("no_gemini_key");
  const model = (await setting("gemini_model")) || "gemini-3.5-flash-lite";
  const sys = `You are a film director planning a short vertical video for social media.
Split the user's idea into exactly ${n} shots. Each shot is ONE clear action, filmable by an AI video model.
Rules:
- "prompt": English, 40-80 words, purely visual (subject, action, setting, camera angle and movement, lighting, mood). Repeat each recurring character's full look (age, hair, clothes, colours) in EVERY shot so they stay identical. No dialogue, no on-screen text.
- "line": optional very short Arabic (Modern Standard) sentence of at most 8 words that a character or narrator would say in that shot, or "" if none.
- "sec": one of ${JSON.stringify(durations)}.
- First shot must hook in the first second; last shot ends on a strong moment.
Aspect ratio: ${aspect}.
${hasRef ? "The user attached a reference PHOTO. Shot 1 starts from that exact photo: describe only how the people/objects already in it move (keep their faces, clothes and setting exactly as in the photo). The idea may be very short, e.g. \"animate them\": then make natural, realistic, gentle motion (smiling, looking at camera, slight head and hand movement, subtle camera push-in).\n" : ""}Return JSON only: {"title":"short Arabic title","shots":[{"prompt":"...","line":"...","sec":${durations[0]}}]}`;
  for (let attempt = 0; attempt < 2; attempt++) {
    const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-goog-api-key": key },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: sys }] },
        contents: [{ role: "user", parts: [{ text: idea.slice(0, 3000) }] }],
        generationConfig: { responseMimeType: "application/json", temperature: 0.6 },
      }),
    });
    const j = await r.json().catch(() => ({}));
    if (r.ok) {
      const text = j?.candidates?.[0]?.content?.parts?.filter((p: any) => p.text && !p.thought).map((p: any) => p.text).join("") ?? "";
      try {
        const o = JSON.parse(text);
        const shots = (o.shots ?? []).slice(0, n).map((s: any, i: number) => ({
          n: i + 1,
          prompt: String(s.prompt ?? "").slice(0, 1500),
          line: String(s.line ?? "").slice(0, 120),
          sec: durations.includes(+s.sec) ? +s.sec : durations[0],
          use_ref: i === 0 || (hasRef && n === 1),
          status: "draft",
        }));
        if (shots.length) return { title: String(o.title ?? "").slice(0, 80), shots };
      } catch (_) { /* retry */ }
    }
    await new Promise((ok) => setTimeout(ok, 1500));
  }
  throw new Error("plan_failed");
}

function inputFor(m: any, shot: any, aspect: string, imageUrl: string | null) {
  const prompt = `${shot.prompt}\n${STYLE}`;
  const duration = String(shot.sec);
  if (m.id.startsWith("hailuo")) return imageUrl ? { prompt, image_url: imageUrl, duration, prompt_optimizer: true } : { prompt, duration, prompt_optimizer: true };
  if (m.id.startsWith("ltx")) {
    const o: Record<string, unknown> = { prompt, duration: Number(shot.sec), resolution: "1080p", fps: 25, generate_audio: false };
    if (imageUrl) { o.image_url = imageUrl; o.aspect_ratio = aspect === "1:1" ? "auto" : aspect; } else o.aspect_ratio = aspect === "1:1" ? "16:9" : aspect;
    return o;
  }
  // Kling family
  const base: Record<string, unknown> = { prompt, duration, negative_prompt: "blur, distort, low quality, text, subtitles, watermark, extra fingers, deformed hands, face morphing" };
  if (imageUrl) base.image_url = imageUrl; else base.aspect_ratio = aspect;
  return base;
}

async function loadProject(id: string, uid: string) {
  const { data: p } = await db.from("vg_projects").select("*").eq("id", id).maybeSingle();
  if (!p || p.user_id !== uid) throw new Error("not_found");
  const { data: m } = await db.from("vg_models").select("*").eq("id", p.model_id).single();
  return { p, m };
}

async function saveShots(id: string, patch: Record<string, unknown>) {
  await db.from("vg_projects").update({ ...patch, updated_at: new Date().toISOString() }).eq("id", id);
}

async function refreshProject(p: any, uid: string) {
  const shots = [...(p.shots ?? [])];
  let changed = false;
  for (const s of shots) {
    if (s.status !== "running" || !s.status_url) continue;
    const r = await falCheck(s);
    if (r.state === "done") { s.status = "done"; s.url = r.url; changed = true; }
    else if (r.state === "failed") {
      s.status = "failed"; s.error = r.error; changed = true;
      if (s.cost && !s.refunded) { await credit(uid, s.cost, "refund", `${p.id}:${s.n}`); s.refunded = true; }
    }
  }
  let merge = p.merge;
  if (merge?.status === "running") {
    const r = await falCheck(merge);
    if (r.state === "done") { merge = { ...merge, status: "done", url: r.url }; changed = true; }
    else if (r.state === "failed") {
      merge = { ...merge, status: "failed", error: r.error }; changed = true;
      if (!merge.refunded) { await credit(uid, MERGE_COST, "refund", `${p.id}:merge`); merge.refunded = true; }
    }
  }
  const status = merge?.status === "done" ? "merged" : shots.some((s) => s.status === "running") ? "rendering" : shots.length && shots.every((s) => s.status === "done") ? "ready" : p.status === "rendering" ? "draft" : p.status;
  if (changed || status !== p.status) await saveShots(p.id, { shots, merge, status });
  return { ...p, shots, merge, status };
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  try {
    const { data: { user } } = await asUser(req).auth.getUser();
    if (!user) return json({ error: "not_logged_in" }, 401);
    const uid = user.id;
    const body = await req.json().catch(() => ({}));

    switch (body.action) {
      case "plan": {
        const { data: m } = await db.from("vg_models").select("*").eq("id", String(body.model_id ?? "")).eq("active", true).maybeSingle();
        if (!m) throw new Error("bad_model");
        const idea = String(body.idea ?? "").trim();
        const refs = Array.isArray(body.ref_paths) ? body.ref_paths.filter((x: string) => String(x).startsWith(uid + "/")).slice(0, 3) : [];
        if (idea.length < (refs.length ? 2 : 10)) throw new Error("idea_too_short");
        const n = Math.min(8, Math.max(1, +body.shots || 4));
        const aspect = ["9:16", "16:9", "1:1"].includes(body.aspect) ? body.aspect : "9:16";
        const plan = await planShots(idea, n, m.durations, aspect, refs.length > 0);
        const { data: p, error } = await db.from("vg_projects").insert({ user_id: uid, title: plan.title, idea, model_id: m.id, aspect, ref_paths: refs, shots: plan.shots }).select().single();
        if (error) throw error;
        return json({ project: p });
      }
      case "save": { // the user edits prompts/lines/durations before rendering
        const { p, m } = await loadProject(String(body.id), uid);
        const incoming = Array.isArray(body.shots) ? body.shots : [];
        const shots = (p.shots ?? []).map((s: any) => {
          const e = incoming.find((x: any) => +x.n === s.n);
          if (!e || s.status === "running" || s.status === "done") return s;
          return { ...s, prompt: String(e.prompt ?? s.prompt).slice(0, 1500), line: String(e.line ?? s.line).slice(0, 120), sec: m.durations.includes(+e.sec) ? +e.sec : s.sec, use_ref: !!e.use_ref };
        });
        await saveShots(p.id, { shots });
        return json({ ok: true });
      }
      case "render": { // body.n = shot number, or omit for every shot not yet done
        const { p, m } = await loadProject(String(body.id), uid);
        const shots = [...(p.shots ?? [])];
        const todo = shots.filter((s) => (body.n ? s.n === +body.n : true) && s.status !== "running" && (body.n ? true : s.status !== "done"));
        if (!todo.length) return json({ project: p });
        const total = todo.reduce((a, s) => a + shotCost(m, s.sec), 0);
        const { data: bal } = await db.from("dm_credits").select("balance").eq("user_id", uid).maybeSingle();
        if ((bal?.balance ?? 0) < total) throw new Error("not_enough_credits");
        let refUrl: string | null = null;
        if (p.ref_paths?.length && m.i2v) {
          const { data: s } = await db.storage.from("vg-refs").createSignedUrl(p.ref_paths[0], 6 * 3600);
          refUrl = s?.signedUrl ?? null;
        }
        for (const s of todo) {
          const cost = shotCost(m, s.sec);
          await credit(uid, -cost, "generate", `${p.id}:${s.n}`);
          try {
            const useImg = s.use_ref && refUrl;
            const job = await falSubmit(useImg ? m.i2v : m.t2v, inputFor(m, s, p.aspect, useImg ? refUrl : null));
            Object.assign(s, { status: "running", cost, refunded: false, error: null, url: null, ...job });
          } catch (e) {
            await credit(uid, cost, "refund", `${p.id}:${s.n}`);
            Object.assign(s, { status: "failed", error: (e as Error).message, cost: 0 });
          }
        }
        await saveShots(p.id, { shots, status: "rendering", merge: null });
        return json({ project: { ...p, shots, status: "rendering", merge: null } });
      }
      case "status": {
        const { p } = await loadProject(String(body.id), uid);
        return json({ project: await refreshProject(p, uid) });
      }
      case "merge": {
        const { p } = await loadProject(String(body.id), uid);
        const fresh = await refreshProject(p, uid);
        const done = fresh.shots.filter((s: any) => s.status === "done" && s.url);
        if (done.length < 2 || done.length !== fresh.shots.length) throw new Error("shots_not_ready");
        await credit(uid, -MERGE_COST, "generate", `${p.id}:merge`);
        try {
          const job = await falSubmit(MERGE_ENDPOINT, { video_urls: done.map((s: any) => s.url) });
          const merge = { status: "running", refunded: false, ...job };
          await saveShots(p.id, { merge });
          return json({ project: { ...fresh, merge } });
        } catch (e) {
          await credit(uid, MERGE_COST, "refund", `${p.id}:merge`);
          throw e;
        }
      }
      default:
        return json({ error: "unknown_action" }, 400);
    }
  } catch (e) {
    return json({ error: (e as Error).message }, 400);
  }
});
