#!/usr/bin/env node
// Summarize Wire headlines into Deepwire Digest stories using ANY LLM:
//   - Local Ollama (native /api/chat with think:false + JSON format)
//   - OpenRouter (https://openrouter.ai/api/v1)
//   - OpenAI, LM Studio, llama.cpp, vLLM, or any OpenAI-compatible endpoint
//
// Zero dependencies. Reads data/wire/<IST date>.json, skips IDs already in
// data/feed/<IST date>.json, enriches context with article snippets, asks the
// LLM for structured Digest JSON, and merges into data/feed/<IST date>.json
// + data/feed/index.json.
//
// Usage:
//   node tools/summarize_digest.mjs                         # auto-detect provider
//   node tools/summarize_digest.mjs --provider ollama --model qwen3:4b --limit 5
//   node tools/summarize_digest.mjs --provider openrouter --model google/gemini-3.1-flash-lite
//   node tools/summarize_digest.mjs --base-url http://127.0.0.1:8080/v1 --model my-model
//   node tools/summarize_digest.mjs --dry-run --limit 3
//
// Env vars (all optional; CLI flags override):
//   LLM_PROVIDER   ollama | openrouter | openai | lmstudio | custom
//   LLM_BASE_URL   OpenAI-compatible base URL (e.g. http://127.0.0.1:1234/v1)
//   LLM_API_KEY    API key (falls back to OPENROUTER_API_KEY / OPENAI_API_KEY)
//   LLM_MODEL      Model ID (e.g. qwen3:4b, google/gemini-3.1-flash-lite)
//   LLM_VIA        Badge label shown in Deepwire UI (e.g. "Ollama", "OpenRouter")
//   LLM_LIMIT      Max new stories to summarize per run (default: 12)
//   OPENROUTER_API_KEY / OPENAI_API_KEY

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { canonicalUrl, dedupItems, titleSimilarity } from "./dedup.mjs";

const ROOT = path.dirname(path.dirname(path.resolve(fileURLToPath(import.meta.url))));
const UA = "deepwire-summarizer/1.0 (https://github.com/mayank9614/deepwire)";
const BEATS = ["Papers & labs", "Dev communities", "Voices", "Asia & global", "Frontier"];
const REGIONS = ["US", "China", "Europe", "Asia", "Hong Kong", "Global"];

function hid(s) {
  return crypto.createHash("md5").update(String(s), "utf8").digest("hex").slice(0, 12);
}

function istDay(date = new Date()) {
  return new Date(date.getTime() + 5.5 * 3600 * 1000).toISOString().slice(0, 10);
}

function parseArgs(argv) {
  const opts = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--dry-run") opts.dryRun = true;
    else if (a === "--no-fetch") opts.noFetch = true;
    else if (a === "--help" || a === "-h") opts.help = true;
    else if (a.startsWith("--") && i + 1 < argv.length) {
      opts[a.slice(2)] = argv[++i];
    }
  }
  return opts;
}

function printHelp() {
  console.log(`Deepwire Digest summarizer (Ollama, OpenRouter, or any OpenAI-compatible LLM)

Flags:
  --provider <name>   ollama | openrouter | openai | lmstudio | custom
  --base-url <url>    API base URL (e.g. http://127.0.0.1:11434 or https://openrouter.ai/api/v1)
  --model <id>        Model name (e.g. qwen3:4b, google/gemini-3.1-flash-lite)
  --via <label>       UI badge text (default: provider name)
  --limit <n>         Max new stories to summarize (default: 12)
  --day <YYYY-MM-DD>  Wire/feed IST date (default: today IST)
  --no-fetch          Skip fetching webpage snippets (faster, title+note only)
  --dry-run           Print JSON output without modifying data/feed/
`);
}

async function detectOllama() {
  const base = (process.env.OLLAMA_HOST || "http://127.0.0.1:11434").replace(/\/+$/, "");
  try {
    const r = await fetch(`${base}/api/tags`, { signal: AbortSignal.timeout(1500) });
    if (!r.ok) return null;
    const j = await r.json();
    const models = (j.models || []).map((m) => m.name).filter(Boolean);
    if (!models.length) return null;
    // Prefer larger general chat model (e.g. qwen3:4b over qwen3:1.7b)
    const preferred =
      models.find((m) => /qwen3:4b/i.test(m)) ||
      models.find((m) => !/embed/i.test(m) && /:([4-9]|[1-9]\d)b/i.test(m)) ||
      models.find((m) => !/embed/i.test(m)) ||
      models[0];
    return { base, model: preferred, models };
  } catch {
    return null;
  }
}

async function resolveConfig(opts) {
  let provider = (opts.provider || process.env.LLM_PROVIDER || "").toLowerCase();
  let baseUrl = (opts["base-url"] || process.env.LLM_BASE_URL || "").replace(/\/+$/, "");
  let model = opts.model || process.env.LLM_MODEL || "";
  let apiKey = process.env.LLM_API_KEY || "";
  let via = opts.via || process.env.LLM_VIA || "";

  if (!provider) {
    if (baseUrl) provider = "custom";
    else if (process.env.OPENROUTER_API_KEY) provider = "openrouter";
    else if (process.env.OPENAI_API_KEY) provider = "openai";
    else {
      const ol = await detectOllama();
      if (ol) {
        provider = "ollama";
        baseUrl = ol.base;
        if (!model) model = ol.model;
      }
    }
  }

  if (provider === "ollama") {
    baseUrl = (baseUrl || process.env.OLLAMA_HOST || "http://127.0.0.1:11434").replace(/\/v1\/?$/, "").replace(/\/+$/, "");
    if (!model) {
      const ol = await detectOllama();
      if (!ol) throw new Error("Ollama provider selected, but no models found at " + baseUrl);
      model = ol.model;
    }
    via = via || "Ollama";
    return { provider, baseUrl, model, apiKey: apiKey || "ollama", via, nativeOllama: true };
  }

  if (provider === "openrouter") {
    baseUrl = baseUrl || "https://openrouter.ai/api/v1";
    apiKey = apiKey || process.env.OPENROUTER_API_KEY || "";
    model = model || "google/gemini-3.1-flash-lite";
    via = via || "OpenRouter";
    if (!apiKey) throw new Error("OPENROUTER_API_KEY (or LLM_API_KEY) is required for OpenRouter.");
    return { provider, baseUrl, model, apiKey, via, nativeOllama: false };
  }

  if (provider === "openai") {
    baseUrl = baseUrl || "https://api.openai.com/v1";
    apiKey = apiKey || process.env.OPENAI_API_KEY || "";
    model = model || "gpt-5-mini";
    via = via || "OpenAI";
    if (!apiKey) throw new Error("OPENAI_API_KEY (or LLM_API_KEY) is required for OpenAI.");
    return { provider, baseUrl, model, apiKey, via, nativeOllama: false };
  }

  if (provider === "lmstudio") {
    baseUrl = baseUrl || "http://127.0.0.1:1234/v1";
    apiKey = apiKey || "lm-studio";
    if (!model) throw new Error("Pass --model <id> (or set LLM_MODEL) for LM Studio.");
    via = via || "LM Studio";
    return { provider, baseUrl, model, apiKey, via, nativeOllama: false };
  }

  if (provider === "custom" && baseUrl) {
    apiKey = apiKey || process.env.OPENROUTER_API_KEY || process.env.OPENAI_API_KEY || "local";
    if (!model) throw new Error("Set LLM_MODEL (or --model <id>) for custom provider.");
    via = via || "LLM";
    return { provider, baseUrl, model, apiKey, via, nativeOllama: false };
  }

  throw new Error(
    "No LLM provider detected.\n" +
      "Set one of:\n" +
      "  - OPENROUTER_API_KEY=<key> (optional: LLM_MODEL=google/gemini-3.1-flash-lite)\n" +
      "  - OPENAI_API_KEY=<key>\n" +
      "  - LLM_BASE_URL=<url> LLM_MODEL=<id> [LLM_API_KEY=<key>]\n" +
      "  - Or start Ollama locally (http://127.0.0.1:11434) with a chat model."
  );
}

function stripHtml(s) {
  return String(s || "")
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<noscript[\s\S]*?<\/noscript>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&#x27;|&apos;/g, "'")
    .replace(/\s+/g, " ")
    .trim();
}

async function fetchHnDiscussion(hnId, maxComments = 6) {
  try {
    const r = await fetch(`https://hn.algolia.com/api/v1/items/${hnId}`, {
      headers: { "User-Agent": UA },
      signal: AbortSignal.timeout(6000),
    });
    if (!r.ok) return { body: "", comments: [] };
    const j = await r.json();
    const body = j.text ? stripHtml(j.text).slice(0, 500) : "";
    const comments = (j.children || [])
      .map((c) => stripHtml(c.text))
      .filter((t) => t.length >= 30)
      .slice(0, maxComments)
      .map((t) => t.slice(0, 280));
    return { body, comments };
  } catch {
    return { body: "", comments: [] };
  }
}

async function fetchSnippet(url, note = "") {
  if (!url || !url.startsWith("https://")) return { snippet: "", discussion: "" };
  if (/\.pdf(\?|$)/i.test(url)) return { snippet: "", discussion: "" };

  // Pull HN discussion even when the primary URL is a Reddit post surfaced via HN
  const hnFromUrl = url.match(/news\.ycombinator\.com\/item\?id=(\d+)/);
  const hnFromNote = String(note || "").match(/news\.ycombinator\.com\/item\?id=(\d+)/);
  const hnId = (hnFromUrl && hnFromUrl[1]) || (hnFromNote && hnFromNote[1]) || "";
  if (hnId) {
    const hn = await fetchHnDiscussion(hnId, 6);
    const discussion = hn.comments.length ? hn.comments.map((c, i) => `Comment ${i + 1}: ${c}`).join("\n") : "";
    if (hnFromUrl) return { snippet: hn.body, discussion };
    return { snippet: hn.body, discussion };
  }

  try {
    const r = await fetch(url, {
      headers: { "User-Agent": UA, Accept: "text/html,application/xhtml+xml,text/plain;q=0.9" },
      redirect: "follow",
      signal: AbortSignal.timeout(7000),
    });
    if (!r.ok) return { snippet: "", discussion: "" };
    const ct = r.headers.get("content-type") || "";
    if (!/text\/html|text\/plain|xhtml/i.test(ct)) return { snippet: "", discussion: "" };
    const html = (await r.text()).slice(0, 120000);
    const desc = (html.match(/<meta[^>]+(?:name|property)=["'](?:og:)?description["'][^>]+content=["']([^"']+)["']/i) || [])[1] || "";
    const main = (html.match(/<(?:article|main)[^>]*>([\s\S]*?)<\/(?:article|main)>/i) || [])[1] || html;
    const body = stripHtml(main).slice(0, 1000);
    return { snippet: [stripHtml(desc), body].filter(Boolean).join(" — ").slice(0, 1100), discussion: "" };
  } catch {
    return { snippet: "", discussion: "" };
  }
}

// Per-kind quotas (Horizon-style balanced digest selection so one source never dominates)
const DEFAULT_QUOTAS = { news: 3, paper: 4, blog: 3, reddit: 2, forum: 2, repo: 2 };
const MIN_SCORE = Number(process.env.MIN_SCORE || 5.0);
const HISTORY_DAYS = Number(process.env.HISTORY_DAYS || 3);

function loadRecentFeedHistory(currentDay, maxDays = HISTORY_DAYS) {
  const dir = path.join(ROOT, "data", "feed");
  if (!fs.existsSync(dir)) return { ids: new Set(), canonUrls: new Set(), titles: [] };
  const files = fs
    .readdirSync(dir)
    .filter((f) => /^\d{4}-\d{2}-\d{2}\.json$/.test(f))
    .map((f) => f.slice(0, 10))
    .filter((d) => d <= currentDay)
    .sort()
    .reverse()
    .slice(0, maxDays + 1); // include current day + previous N days

  const ids = new Set();
  const canonUrls = new Set();
  const titles = [];
  for (const d of files) {
    try {
      const lst = JSON.parse(fs.readFileSync(path.join(dir, `${d}.json`), "utf8"));
      for (const x of lst) {
        if (x?.id) ids.add(x.id);
        const ck = canonicalUrl(x?.url);
        if (ck) canonUrls.add(ck);
        if (x?.title) titles.push(x.title);
      }
    } catch {}
  }
  return { ids, canonUrls, titles };
}

function isAlreadyCovered(item, history) {
  if (history.ids.has(item.id)) return true;
  const ck = canonicalUrl(item.url);
  if (ck && history.canonUrls.has(ck)) return true;
  if (item.kind !== "repo") {
    for (const prevTitle of history.titles) {
      if (titleSimilarity(item.title, prevTitle) >= 0.62) return true;
    }
  }
  return false;
}

const RUBRIC_SYSTEM = `You are a senior AI news editor scoring candidate stories from 0 to 10.
Rubric:
- 9-10 Groundbreaking: major model release, critical safety audit, landmark benchmark/result, major industry shift
- 7-8 High value: strong technical finding, novel agent/research paper, major open-source tool, deep engineering analysis
- 5-6 Interesting: useful update, notable community debate, solid repo or regional AI development
- 3-4 Low priority: minor tool, routine update, thin discussion, repetitive post
- 0-2 Noise: off-topic, meme, spam, non-AI news

Return ONLY a JSON object mapping each candidate index string to its numeric score (e.g. {"0":8,"1":6,"2":3}).`;

async function rubricScoreCandidates(cfg, pool) {
  if (!pool.length) return new Map();
  const lines = pool.map((x, i) => {
    const meta = [
      x.source,
      x.kind,
      x.score != null ? `score=${x.score}` : "",
      x.comments != null ? `cmts=${x.comments}` : "",
      Array.isArray(x.also_on) && x.also_on.length ? `also_on=${x.also_on.join(",")}` : "",
    ].filter(Boolean).join(", ");
    const note = x.note ? ` — ${String(x.note).replace(/\s+/g, " ").slice(0, 120)}` : "";
    return `[${i}] (${meta}) ${x.title}${note}`;
  });
  try {
    const raw = await callLlm(cfg, RUBRIC_SYSTEM, lines.join("\n"));
    const parsed = extractJson(raw);
    const scores = new Map();
    for (let i = 0; i < pool.length; i++) {
      const v = Number(parsed[String(i)] ?? parsed[i]);
      if (Number.isFinite(v)) scores.set(i, Math.max(0, Math.min(10, v)));
    }
    return scores;
  } catch (err) {
    console.log(`  WARN rubric pre-score failed (${err.message}); falling back to heuristic ranking`);
    return new Map();
  }
}

function selectBalanced(scored, limit, quotas = DEFAULT_QUOTAS) {
  // Prefer higher LLM rubric score, then cross-source mentions, then heuristic rankItem
  const ranked = [...scored].sort((a, b) => {
    const sa = a._rubric ?? -1;
    const sb = b._rubric ?? -1;
    if (sa !== sb) return sb - sa;
    const ma = (a.also_on?.length || 0);
    const mb = (b.also_on?.length || 0);
    if (ma !== mb) return mb - ma;
    return rankItem(b) - rankItem(a);
  });

  // Pass 1: respect per-kind quotas so every beat is represented
  const used = {};
  const picked = [];
  const leftovers = [];
  for (const item of ranked) {
    if (picked.length >= limit) break;
    const k = item.kind || "news";
    const cap = quotas[k] ?? 2;
    if ((used[k] || 0) < cap) {
      used[k] = (used[k] || 0) + 1;
      picked.push(item);
    } else {
      leftovers.push(item);
    }
  }

  // Pass 2: fill any remaining slots with highest-scoring leftovers
  for (const item of leftovers) {
    if (picked.length >= limit) break;
    picked.push(item);
  }
  return picked;
}

function rankItem(x) {
  const kindBoost = { news: 50, blog: 35, paper: 25, repo: 20, forum: 15, reddit: 18 }[x.kind] || 10;
  const scoreBoost = Math.min(80, Math.sqrt(Math.max(0, x.score || 0)) * 3);
  const noteBoost = x.note ? 10 : 0;
  const labBoost = /OpenAI|DeepMind|Anthropic|Simon Willison|Hugging Face|METR|Fermion/i.test(x.source || "") ? 30 : 0;
  return kindBoost + scoreBoost + noteBoost + labBoost;
}

function extractJson(raw) {
  let s = String(raw || "").trim();
  s = s.replace(/<think>[\s\S]*?<\/think>/gi, "").trim();
  s = s.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/i, "").trim();
  try {
    return JSON.parse(s);
  } catch {}
  const m = s.match(/\{[\s\S]*\}/);
  if (!m) throw new Error("No JSON object found in LLM output: " + s.slice(0, 200));
  return JSON.parse(m[0]);
}

async function callLlmOnce(cfg, systemPrompt, userPrompt) {
  if (cfg.nativeOllama) {
    const r = await fetch(`${cfg.baseUrl}/api/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: cfg.model,
        stream: false,
        think: false,
        format: "json",
        options: { temperature: 0.15, num_predict: 450 },
        messages: [
          { role: "system", content: systemPrompt },
          { role: "user", content: userPrompt },
        ],
      }),
      signal: AbortSignal.timeout(90000),
    });
    if (!r.ok) {
      const err = new Error(`Ollama HTTP ${r.status}: ${(await r.text()).slice(0, 200)}`);
      err.status = r.status;
      throw err;
    }
    const j = await r.json();
    return j.message?.content || "";
  }

  const endpoint = cfg.baseUrl.endsWith("/chat/completions") ? cfg.baseUrl : `${cfg.baseUrl}/chat/completions`;
  const headers = {
    "Content-Type": "application/json",
    Authorization: `Bearer ${cfg.apiKey}`,
  };
  if (cfg.provider === "openrouter") {
    headers["HTTP-Referer"] = "https://github.com/mayank9614/deepwire";
    headers["X-Title"] = "Deepwire";
  }

  const r = await fetch(endpoint, {
    method: "POST",
    headers,
    body: JSON.stringify({
      model: cfg.model,
      temperature: 0.15,
      max_tokens: 480,
      messages: [
        { role: "system", content: systemPrompt },
        { role: "user", content: userPrompt },
      ],
    }),
    signal: AbortSignal.timeout(60000),
  });
  if (!r.ok) {
    const err = new Error(`LLM HTTP ${r.status}: ${(await r.text()).slice(0, 240)}`);
    err.status = r.status;
    throw err;
  }
  const j = await r.json();
  return j.choices?.[0]?.message?.content || "";
}

async function callLlm(cfg, systemPrompt, userPrompt, retries = 2) {
  let lastErr;
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      return await callLlmOnce(cfg, systemPrompt, userPrompt);
    } catch (err) {
      lastErr = err;
      const retryable = !err.status || err.status === 429 || err.status >= 500;
      if (!retryable || attempt === retries) throw err;
      await new Promise((res) => setTimeout(res, 1000 * Math.pow(2, attempt)));
    }
  }
  throw lastErr;
}

async function callLlmJson(cfg, systemPrompt, userPrompt) {
  const raw = await callLlm(cfg, systemPrompt, userPrompt);
  try {
    return extractJson(raw);
  } catch {
    // Horizon-style single JSON repair attempt
    const repaired = await callLlm(
      cfg,
      "Fix the following malformed output and return ONLY a single valid JSON object. No markdown fences, no commentary.",
      raw.slice(0, 2000),
      1
    );
    return extractJson(repaired);
  }
}

const SYSTEM_PROMPT = `You are an editor for Deepwire, an AI & agent engineering news digest.
Given one news item (title, source, kind, metadata, optional snippet, and optional community discussion), output ONLY a single valid JSON object with these keys:
{
  "title": "Crisp English headline, <= 120 chars, factual (translate if non-English)",
  "region": one of ${JSON.stringify(REGIONS)},
  "beat": one of ${JSON.stringify(BEATS)},
  "summary": "1-2 concise factual English sentences strictly grounded in the provided text. When community discussion is provided, briefly capture what practitioners actually observed or questioned. Do NOT invent numbers, benchmarks, or claims not in the input.",
  "why": "1 concise practical takeaway for developers building AI agents or LLM apps.",
  "tags": ["2 to 4 short lowercase tags"],
  "signal": integer 1 to 10 (9-10 major frontier release/audit, 7-8 strong technical finding/tool, 5-6 solid update, 1-4 minor)
}
CRITICAL: Preserve exact model names and version numbers from the input verbatim (e.g. if the input says 'Opus 5.6', write 'Opus 5.6' — NEVER downgrade or guess an older version like 'Claude 3.5 Opus').`;

function normalizeStory(parsed, wireItem) {
  const beat = BEATS.includes(parsed.beat) ? parsed.beat : wireItem.kind === "paper" ? "Papers & labs" : wireItem.kind === "forum" || wireItem.kind === "reddit" ? "Dev communities" : "Frontier";
  const region = REGIONS.includes(parsed.region) ? parsed.region : /qbitai|ithome|sina|alibaba|deepseek|qwen|kimi/i.test(`${wireItem.source} ${wireItem.title}`) ? "China" : "Global";
  const sig = Math.max(1, Math.min(10, Math.round(Number(parsed.signal) || 6)));
  const tags = Array.isArray(parsed.tags)
    ? parsed.tags.map((t) => String(t).toLowerCase().trim().replace(/[^a-z0-9-]/g, "-")).filter(Boolean).slice(0, 4)
    : [];

  const story = {
    title: String(parsed.title || wireItem.title).trim().slice(0, 240),
    url: wireItem.url,
    source: wireItem.source || "",
    region,
    date: String(wireItem.posted || "").slice(0, 10) || istDay(),
    summary: String(parsed.summary || wireItem.note || wireItem.title).trim().slice(0, 600),
    why: String(parsed.why || "").trim().slice(0, 300),
    tags,
    signal: sig,
    beat,
  };
  if (Array.isArray(wireItem.also_on) && wireItem.also_on.length) {
    story.also_on = wireItem.also_on.slice(0, 4);
  }
  return story;
}

function mergeFeed(day, items, via) {
  const now = new Date();
  const seen = now.toISOString();
  const dir = path.join(ROOT, "data", "feed");
  fs.mkdirSync(dir, { recursive: true });
  const filePath = path.join(dir, `${day}.json`);
  const lst = fs.existsSync(filePath) ? JSON.parse(fs.readFileSync(filePath, "utf8")) : [];
  const pos = new Map(lst.map((x, i) => [x.id, i]));
  let added = 0;

  for (const it of items) {
    const x = { ...it, id: hid(it.url || it.title), via, seen };
    if (pos.has(x.id)) {
      const old = lst[pos.get(x.id)];
      old.signal = Math.max(old.signal || 0, x.signal);
      if (!String(old.via || "").includes(via)) old.via = old.via ? `${old.via} + ${via}` : via;
    } else {
      pos.set(x.id, lst.length);
      lst.push(x);
      added++;
    }
  }

  lst.sort((a, b) => String(b.seen).localeCompare(String(a.seen)));
  fs.writeFileSync(filePath, JSON.stringify(lst));

  const ipath = path.join(dir, "index.json");
  const index = fs.existsSync(ipath) ? JSON.parse(fs.readFileSync(ipath, "utf8")) : { days: [] };
  if (!Array.isArray(index.days)) index.days = [];
  const row = index.days.find((r) => r.d === day);
  if (row) row.n = lst.length;
  else index.days.push({ d: day, n: lst.length });
  index.days.sort((a, b) => b.d.localeCompare(a.d));
  index.updated = seen;
  fs.writeFileSync(ipath, JSON.stringify(index));
  console.log(`${added} new summarized stories in data/feed/${day}.json (${lst.length} total that day, via ${via})`);
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) return printHelp();

  const cfg = await resolveConfig(opts);
  const day = opts.day || istDay();
  const limit = Math.max(1, Math.min(40, Number(opts.limit || process.env.LLM_LIMIT || 12)));

  const wirePath = path.join(ROOT, "data", "wire", `${day}.json`);
  if (!fs.existsSync(wirePath)) {
    throw new Error(`Wire file not found: ${wirePath}. Run node tools/fetch_latest.mjs first.`);
  }
  const wireItems = JSON.parse(fs.readFileSync(wirePath, "utf8"));
  const history = opts["no-history"] ? { ids: new Set(), canonUrls: new Set(), titles: [] } : loadRecentFeedHistory(day);

  // Step 1: Cross-source URL + fuzzy topic deduplication
  const { items: dedupedWire, removed: dupRemoved } = dedupItems(wireItems);
  const fresh = dedupedWire
    .filter((x) => x?.url && !isAlreadyCovered(x, history))
    .sort((a, b) => rankItem(b) - rankItem(a));

  if (!fresh.length) {
    console.log(`No new unsummarized Wire items left for ${day} (after dedup & ${HISTORY_DAYS}d history check).`);
    return;
  }

  // Step 2: Horizon-style rubric pre-score + threshold filter + balanced per-kind quotas
  const poolSize = Math.min(fresh.length, Math.max(limit * 3, 24));
  const pool = fresh.slice(0, poolSize);
  let scoredPool = pool;
  if (!opts.dryRun || pool.length > limit) {
    console.log(`Pre-scoring ${pool.length} deduplicated candidates (merged ${dupRemoved} dupes, skipped ${dedupedWire.length - fresh.length} already covered)`);
    const rubricScores = await rubricScoreCandidates(cfg, pool);
    if (rubricScores.size > 0) {
      scoredPool = pool
        .map((x, i) => ({ ...x, _rubric: rubricScores.has(i) ? rubricScores.get(i) : null }))
        .filter((x) => x._rubric === null || x._rubric >= MIN_SCORE);
      console.log(`Rubric filter (>= ${MIN_SCORE}): ${scoredPool.length}/${pool.length} passed`);
      if (scoredPool.length < Math.min(limit, pool.length)) {
        // Keep highest scoring items so the digest isn't empty on quiet days
        scoredPool = pool.map((x, i) => ({ ...x, _rubric: rubricScores.has(i) ? rubricScores.get(i) : 0 }));
      }
    }
  }

  const candidates = selectBalanced(scoredPool, limit);
  const quotaSummary = {};
  candidates.forEach((x) => { quotaSummary[x.kind] = (quotaSummary[x.kind] || 0) + 1; });

  console.log(`Using provider=${cfg.provider} model=${cfg.model} via=${cfg.via} (${candidates.length} balanced candidates for ${day}: ${JSON.stringify(quotaSummary)})`);

  const results = [];
  for (const [idx, item] of candidates.entries()) {
    const { snippet, discussion } = opts.noFetch ? { snippet: "", discussion: "" } : await fetchSnippet(item.url, item.note);
    const alsoStr = Array.isArray(item.also_on) && item.also_on.length ? `Also discussed on: ${item.also_on.join(", ")}` : "";
    const userPrompt = [
      `Title: ${item.title}`,
      `Source: ${item.source} (${item.kind})`,
      `URL: ${item.url}`,
      item.posted ? `Posted: ${item.posted}` : "",
      item.score !== null && item.score !== undefined ? `Score: ${item.score}` : "",
      item.comments !== null && item.comments !== undefined ? `Comments: ${item.comments}` : "",
      alsoStr,
      item.note && !/^via HN:/.test(item.note) ? `Note: ${item.note}` : "",
      snippet ? `Snippet: ${snippet}` : "",
      discussion ? `Community discussion:\n${discussion}` : "",
    ]
      .filter(Boolean)
      .join("\n");

    try {
      const parsed = await callLlmJson(cfg, SYSTEM_PROMPT, userPrompt);
      const story = normalizeStory(parsed, item);
      results.push(story);
      console.log(`  [${idx + 1}/${candidates.length}] (${story.signal}/10) ${story.beat} | ${story.title}`);
    } catch (err) {
      console.log(`  [${idx + 1}/${candidates.length}] SKIP ${item.title.slice(0, 60)}: ${err.message}`);
    }
  }

  if (!results.length) {
    console.log("No stories were summarized successfully.");
    return;
  }

  if (opts.dryRun) {
    console.log("\n--- DRY RUN OUTPUT ---");
    console.log(JSON.stringify(results, null, 2));
    return;
  }

  mergeFeed(day, results, cfg.via);
}

main().catch((err) => {
  console.error("ERROR:", err.message);
  process.exit(1);
});
