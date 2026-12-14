// Berrah Tube — YouTube research helper (keywords, channel analysis, AI titles).
// POST { action, ... } with the user's Supabase JWT. Admin only for now.
import { admin, asUser, cors, json } from "../_shared/ig.ts";

const YT = "https://www.googleapis.com/youtube/v3";
const db = admin();

async function setting(key: string): Promise<string> {
  const env = Deno.env.get(key.toUpperCase());
  if (env) return env;
  const { data } = await db.from("dm_settings").select("value").eq("key", key).maybeSingle();
  return data?.value ?? "";
}

async function cached<T>(key: string, hours: number, fn: () => Promise<T>): Promise<T> {
  const { data } = await db.from("yt_cache").select("value, created_at").eq("key", key).maybeSingle();
  if (data && Date.now() - new Date(data.created_at).getTime() < hours * 3600e3) return data.value as T;
  const value = await fn();
  await db.from("yt_cache").upsert({ key, value, created_at: new Date().toISOString() });
  return value;
}

async function yt(path: string, params: Record<string, string>) {
  const key = await setting("yt_api_key");
  if (!key) throw new Error("no_yt_key");
  const u = new URL(`${YT}/${path}`);
  for (const [k, v] of Object.entries(params)) u.searchParams.set(k, v);
  u.searchParams.set("key", key);
  const r = await fetch(u);
  const j = await r.json();
  if (!r.ok) throw new Error(j?.error?.message ?? `youtube_${r.status}`);
  return j;
}

// ---------- keywords (YouTube autocomplete, no key needed) ----------
async function suggest(q: string, hl = "ar", gl = "DZ"): Promise<string[]> {
  const u = new URL("https://suggestqueries.google.com/complete/search");
  u.searchParams.set("client", "firefox");
  u.searchParams.set("ds", "yt");
  u.searchParams.set("hl", hl);
  u.searchParams.set("gl", gl);
  u.searchParams.set("q", q);
  const r = await fetch(u, { headers: { "User-Agent": "Mozilla/5.0" } });
  if (!r.ok) return [];
  const j = await r.json();
  return Array.isArray(j?.[1]) ? j[1] : [];
}

const AR_LETTERS = "ا ب ت ج ح د ر س ش ص ط ع ف ق ك ل م ن ه و ي".split(" ");

async function keywordIdeas(seed: string) {
  return await cached(`kw:${seed}`, 24, async () => {
    const base = await suggest(seed);
    const extra = await Promise.all([
      ...AR_LETTERS.map((l) => suggest(`${seed} ${l}`)),
      ...["باك", "2027", "شرح", "تمارين", "ملخص"].map((w) => suggest(`${seed} ${w}`)),
    ]);
    const score = new Map<string, number>();
    base.forEach((s, i) => score.set(s, (score.get(s) ?? 0) + 20 - i));
    extra.flat().forEach((s, i) => score.set(s, (score.get(s) ?? 0) + Math.max(1, 10 - (i % 10))));
    return [...score.entries()].sort((a, b) => b[1] - a[1]).slice(0, 60).map(([q, s]) => ({ q, s }));
  });
}

// ---------- keyword competition (uses search = 100 quota units) ----------
async function keywordCheck(q: string) {
  return await cached(`kc:${q}`, 24, async () => {
    const s = await yt("search", { part: "snippet", q, type: "video", maxResults: "15", regionCode: "DZ", relevanceLanguage: "ar" });
    const ids = s.items.map((i: any) => i.id.videoId).join(",");
    const v = ids ? await yt("videos", { part: "statistics,snippet", id: ids }) : { items: [] };
    const now = Date.now();
    const vids = v.items.map((x: any) => {
      const days = Math.max(1, (now - new Date(x.snippet.publishedAt).getTime()) / 864e5);
      const views = +x.statistics.viewCount || 0;
      return {
        id: x.id, title: x.snippet.title, channel: x.snippet.channelTitle, views,
        days: Math.round(days), perDay: Math.round(views / days),
        exact: x.snippet.title.includes(q),
      };
    });
    const sorted = vids.map((x: any) => x.views).sort((a: number, b: number) => a - b);
    const median = sorted.length ? sorted[Math.floor(sorted.length / 2)] : 0;
    const exactShare = vids.length ? vids.filter((x: any) => x.exact).length / vids.length : 0;
    const sug = await suggest(q);
    // Rough 0–100 scores. Demand: autocomplete presence + median views. Competition: exact-title share + median views.
    const demand = Math.min(100, Math.round(sug.length * 5 + Math.log10(median + 1) * 12));
    const competition = Math.min(100, Math.round(exactShare * 60 + Math.log10(median + 1) * 8));
    const overall = Math.max(0, Math.min(100, Math.round(demand - competition / 2 + 40)));
    return { q, demand, competition, overall, median, videos: vids };
  });
}

// ---------- channel analysis ----------
async function channel(input: string) {
  const s = input.trim();
  const m = s.match(/(UC[\w-]{22})/);
  const h = s.match(/@([\w.\-]+)/);
  const params: Record<string, string> = { part: "snippet,statistics,contentDetails" };
  if (m) params.id = m[1];
  else params.forHandle = h ? `@${h[1]}` : (s.startsWith("@") ? s : `@${s}`);
  return await cached(`ch:${params.id ?? params.forHandle}`, 6, async () => {
    const c = await yt("channels", params);
    const ch = c.items?.[0];
    if (!ch) throw new Error("channel_not_found");
    const uploads = ch.contentDetails.relatedPlaylists.uploads;
    const ids: string[] = [];
    let page = "";
    for (let i = 0; i < 2; i++) {
      const p = await yt("playlistItems", { part: "contentDetails", playlistId: uploads, maxResults: "50", ...(page ? { pageToken: page } : {}) });
      ids.push(...p.items.map((x: any) => x.contentDetails.videoId));
      page = p.nextPageToken ?? "";
      if (!page) break;
    }
    const videos: any[] = [];
    for (let i = 0; i < ids.length; i += 50) {
      const v = await yt("videos", { part: "snippet,statistics,contentDetails", id: ids.slice(i, i + 50).join(",") });
      videos.push(...v.items);
    }
    const now = Date.now();
    const list = videos.map((x: any) => {
      const days = Math.max(1, (now - new Date(x.snippet.publishedAt).getTime()) / 864e5);
      const views = +x.statistics.viewCount || 0, likes = +x.statistics.likeCount || 0, comments = +x.statistics.commentCount || 0;
      const dur = x.contentDetails.duration as string;
      const sec = (+(dur.match(/(\d+)H/)?.[1] ?? 0)) * 3600 + (+(dur.match(/(\d+)M/)?.[1] ?? 0)) * 60 + (+(dur.match(/(\d+)S/)?.[1] ?? 0));
      return {
        id: x.id, title: x.snippet.title, published: x.snippet.publishedAt, thumb: x.snippet.thumbnails?.medium?.url,
        views, likes, comments, days: Math.round(days), perDay: +(views / days).toFixed(1),
        engagement: views ? +(((likes + comments) / views) * 100).toFixed(2) : 0,
        short: sec > 0 && sec <= 180, seconds: sec, tags: x.snippet.tags ?? [],
      };
    });
    const avg = list.length ? list.reduce((a, b) => a + b.views, 0) / list.length : 0;
    return {
      id: ch.id, title: ch.snippet.title, handle: ch.snippet.customUrl, thumb: ch.snippet.thumbnails?.default?.url,
      subs: +ch.statistics.subscriberCount || 0, views: +ch.statistics.viewCount || 0, count: +ch.statistics.videoCount || 0,
      avgViews: Math.round(avg), videos: list,
    };
  });
}

// ---------- AI (Gemini) ----------
async function ai(task: string, input: string) {
  const key = await setting("gemini_api_key");
  if (!key) throw new Error("no_gemini_key");
  const model = (await setting("gemini_model")) || "gemini-3.5-flash-lite";
  const sys = `أنت خبير يوتيوب لقناة تعليمية جزائرية في الفيزياء (الأستاذ براح، Berrah Physics) موجّهة لتلاميذ السنة الثالثة ثانوي والباكالوريا.
اكتب بالعربية الفصحى البسيطة. لا تخترع أرقامًا أو وعودًا. التزم بمنهاج الباك الجزائري.`;
  const prompts: Record<string, string> = {
    titles: `اقترح 10 عناوين يوتيوب قوية (أقل من 70 حرفًا) لفيديو موضوعه: «${input}». ضع الكلمة المفتاحية في بداية العنوان. أعد JSON فقط: {"titles":["..."]}`,
    description: `اكتب وصف يوتيوب لفيديو موضوعه: «${input}». أول سطرين جذّابان ويحتويان الكلمة المفتاحية، ثم نقاط محتوى الفيديو، ثم دعوة للاشتراك وزيارة https://berrah.app، ثم 5 هاشتاغات. أعد JSON فقط: {"description":"..."}`,
    tags: `اقترح 25 وسمًا (tags) ليوتيوب لفيديو موضوعه: «${input}» بالعربية مع بعض المصطلحات الفرنسية الشائعة في الجزائر. أعد JSON فقط: {"tags":["..."]}`,
    ideas: `اقترح 10 أفكار فيديوهات يوتيوب مطلوبة الآن لتلاميذ الباك حول: «${input}»، مع عنوان وسبب قصير لكل فكرة. أعد JSON فقط: {"ideas":[{"title":"...","why":"..."}]}`,
    script: `اكتب سكريبت فيديو قصير (Short) مدته 30–45 ثانية حول: «${input}»: خطّاف في الجملة الأولى، ثم الشرح خطوة بخطوة، ثم دعوة للتعليق. أعد JSON فقط: {"script":"..."}`,
  };
  const prompt = prompts[task];
  if (!prompt) throw new Error("unknown_task");
  const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-goog-api-key": key },
    body: JSON.stringify({
      systemInstruction: { parts: [{ text: sys }] },
      contents: [{ role: "user", parts: [{ text: prompt }] }],
      generationConfig: { responseMimeType: "application/json", temperature: 0.8 },
    }),
  });
  const j = await r.json();
  if (!r.ok) throw new Error(j?.error?.message ?? `gemini_${r.status}`);
  const text = j?.candidates?.[0]?.content?.parts?.filter((p: any) => p.text && !p.thought).map((p: any) => p.text).join("") ?? "{}";
  try { return JSON.parse(text); } catch { return { raw: text }; }
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  try {
    const { data: isAdmin } = await asUser(req).rpc("dm_is_admin");
    if (!isAdmin) return json({ error: "not_allowed" }, 403);
    const body = await req.json().catch(() => ({}));
    switch (body.action) {
      case "status":
        return json({ yt: !!(await setting("yt_api_key")), gemini: !!(await setting("gemini_api_key")) });
      case "keywords":
        return json({ items: await keywordIdeas(String(body.q ?? "").trim()) });
      case "keyword":
        return json(await keywordCheck(String(body.q ?? "").trim()));
      case "channel":
        return json(await channel(String(body.channel ?? "")));
      case "ai":
        return json(await ai(String(body.task), String(body.input ?? "")));
      default:
        return json({ error: "unknown_action" }, 400);
    }
  } catch (e) {
    return json({ error: (e as Error).message }, 400);
  }
});
