#!/usr/bin/env node
// Fetch live AI news headlines into data/wire/<IST date>.json (same schema as add_wire.py)
// and optionally merge curated JSON batches into data/wire/ or data/feed/.
//
// Usage:
//   node tools/fetch_latest.mjs                  # fetch live sources -> data/wire/<IST date>.json
//   node tools/fetch_latest.mjs --wire file.json # merge headline batch -> data/wire/<IST date>.json
//   node tools/fetch_latest.mjs --feed file.json [--via Claude]  # merge story batch -> data/feed/<IST date>.json

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { canonicalUrl, dedupItems } from "./dedup.mjs";

const ROOT = path.dirname(path.dirname(path.resolve(fileURLToPath(import.meta.url))));
const UA = "deepwire-fetcher/1.0 (https://github.com/mayank9614/deepwire)";
const KINDS = new Set(["reddit", "blog", "repo", "paper", "forum", "news"]);
const AI_RE = /\b(ai|llm|llms|agent|agents|agentic|claude|anthropic|openai|gpt|codex|gemini|deepmind|deepseek|qwen|kimi|mistral|llama|mcp|model|models|inference|eval|evals|benchmark|benchmarks|harness|sandbox|lora|rag|transformer|moe|neural|token|tokens|reasoning|vllm|nvidia|cuda|robot|embodied|huggingface|hugging face|neutrino|firecracker|gvisor)\b/i;

function hid(s) {
  return crypto.createHash("md5").update(String(s), "utf8").digest("hex").slice(0, 12);
}

function istDay(date = new Date()) {
  const ist = new Date(date.getTime() + 5.5 * 3600 * 1000);
  return ist.toISOString().slice(0, 10);
}

function toNum(v) {
  const n = Number(v);
  return v === null || v === undefined || v === "" || !Number.isFinite(n) ? null : Math.trunc(n);
}

function safeHttps(u) {
  const s = String(u || "").trim();
  return s.startsWith("https://") ? s : "";
}

function stripHtml(s) {
  return String(s || "")
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
    .replace(/<[^>]+>/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&#x27;|&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCharCode(parseInt(h, 16)))
    .replace(/\s+/g, " ")
    .trim();
}

function toIsoDate(raw) {
  if (!raw) return "";
  const t = Date.parse(raw);
  if (!Number.isFinite(t)) return "";
  return new Date(t).toISOString();
}

async function getText(url, timeoutMs = 20000) {
  const r = await fetch(url, {
    headers: { "User-Agent": UA, Accept: "*/*" },
    redirect: "follow",
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  return r.text();
}

// ---- Reddit OAuth (script app) ----
// Requires REDDIT_CLIENT_ID and REDDIT_CLIENT_SECRET env vars from
// https://www.reddit.com/prefs/apps (create a "script" app).
const REDDIT_CLIENT_ID = process.env.REDDIT_CLIENT_ID;
const REDDIT_CLIENT_SECRET = process.env.REDDIT_CLIENT_SECRET;
const DEFAULT_REDDIT_SUBS = [
  // Local & open-weight models
  "LocalLLaMA", "LocalLLM", "ollama", "OpenWebUI", "DeepSeek", "Qwen", "MistralAI",
  // Coding agents & workflows
  "ClaudeCode", "ClaudeAI", "claude", "codex", "cursor", "ChatGPTCoding", "vibecoding",
  // Agents, frameworks & MCP
  "AI_Agents", "LLMDevs", "LangChain", "AutoGenAI", "crewai", "mcp",
  // Frontier labs
  "OpenAI", "Anthropic", "GeminiAI", "ChatGPT",
  // Research & ecosystem
  "MachineLearning", "learnmachinelearning", "singularity",
  "ArtificialIntelligence", "ArtificialInteligence", "artificial",
];
const REDDIT_SUBS = (process.env.REDDIT_SUBS || DEFAULT_REDDIT_SUBS.join(","))
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean);

let _redditToken = null;
let _redditTokenExp = 0;

const TARGET_REDDIT_SUBS = new RegExp(`^(${DEFAULT_REDDIT_SUBS.join("|")})$`, "i");
const EXCLUDE_REDDIT_SUBS = /^(antiai|gamingnews|TibiaMMO|HENRYUK|VLC|cscareerquestions)$/i;

async function redditToken() {
  if (!REDDIT_CLIENT_ID || !REDDIT_CLIENT_SECRET) {
    throw new Error("REDDIT_CLIENT_ID / REDDIT_CLIENT_SECRET not set");
  }
  if (_redditToken && Date.now() < _redditTokenExp) return _redditToken;
  const oauthUa = `deepwire:v1.0 (by /u/${process.env.REDDIT_USERNAME || "deepwire"})`;
  const r = await fetch("https://www.reddit.com/api/v1/access_token", {
    method: "POST",
    headers: {
      Authorization: "Basic " + Buffer.from(`${REDDIT_CLIENT_ID}:${REDDIT_CLIENT_SECRET}`).toString("base64"),
      "Content-Type": "application/x-www-form-urlencoded",
      "User-Agent": oauthUa,
    },
    body: "grant_type=client_credentials",
    signal: AbortSignal.timeout(20000),
  });
  if (!r.ok) throw new Error(`token HTTP ${r.status}`);
  const j = await r.json();
  if (!j.access_token) throw new Error("no access_token in response");
  _redditToken = j.access_token;
  _redditTokenExp = Date.now() + (Number(j.expires_in) || 3600) * 1000 - 60 * 1000;
  return _redditToken;
}

async function subredditNew(sub, token, limit = 25) {
  const oauthUa = `deepwire:v1.0 (by /u/${process.env.REDDIT_USERNAME || "deepwire"})`;
  const r = await fetch(`https://oauth.reddit.com/r/${sub}/new?limit=${limit}&raw_json=1`, {
    headers: { Authorization: `Bearer ${token}`, "User-Agent": oauthUa },
    signal: AbortSignal.timeout(20000),
  });
  if (!r.ok) throw new Error(`r/${sub} HTTP ${r.status}`);
  const j = await r.json();
  return (j.data?.children || []).map((c) => c.data);
}

async function redditViaHn(days = 30, maxItems = 40) {
  const since = Math.floor(Date.now() / 1000) - days * 86400;
  const out = [];
  const seenUrls = new Set();
  for (let page = 0; page < 4; page++) {
    const j = JSON.parse(
      await getText(`https://hn.algolia.com/api/v1/search_by_date?query=reddit.com/r/&tags=story&numericFilters=created_at_i>${since}&hitsPerPage=100&page=${page}`)
    );
    const hits = j.hits || [];
    for (const h of hits) {
      const rawUrl = String(h.url || "");
      const m = rawUrl.match(/^https?:\/\/(?:www\.|old\.)?reddit\.com\/r\/([^/]+)\/(comments|s)\/[^\s?#]+/i);
      if (!m) continue;
      const sub = m[1];
      if (EXCLUDE_REDDIT_SUBS.test(sub)) continue;
      if (!TARGET_REDDIT_SUBS.test(sub) && !AI_RE.test(h.title || "")) continue;
      const cleanUrl = rawUrl.replace(/^http:\/\//i, "https://").replace(/^https:\/\/old\.reddit\.com/i, "https://www.reddit.com");
      if (seenUrls.has(cleanUrl)) continue;
      seenUrls.add(cleanUrl);
      out.push({
        title: h.title,
        url: cleanUrl,
        kind: "reddit",
        source: `r/${sub}`,
        source_url: `https://www.reddit.com/r/${sub}/`,
        posted: h.created_at,
        score: h.points,
        comments: h.num_comments,
        note: `via HN: https://news.ycombinator.com/item?id=${h.objectID}`,
      });
      if (out.length >= maxItems) return out;
    }
    if (hits.length < 100) break;
  }
  return out;
}

// ---- Arctic Shift (no-auth Reddit archive fallback) ----
// https://arctic-shift.photon-reddit.com — public Reddit archive, no API key needed.
// Returns posts in a Reddit-like shape so we can reuse the same mapping.
const ARCTIC_BASE = process.env.ARCTIC_BASE || "https://arctic-shift.photon-reddit.com";

async function arcticSubredditNew(sub, limit = 25) {
  const url = `${ARCTIC_BASE}/api/posts/search?subreddit=${encodeURIComponent(sub)}&limit=${limit}&sort=desc`;
  const r = await fetch(url, {
    headers: { "User-Agent": UA, Accept: "application/json" },
    signal: AbortSignal.timeout(20000),
  });
  if (!r.ok) throw new Error(`arctic r/${sub} HTTP ${r.status}`);
  const j = await r.json();
  const data = Array.isArray(j) ? j : j.data || [];
  // Normalize Arctic Shift fields to Reddit's shape.
  return data.map((p) => ({
    title: p.title,
    selftext: p.selftext || "",
    permalink: p.permalink || `/r/${p.subreddit}/comments/${p.id}/`,
    subreddit: p.subreddit || sub,
    created_utc: p.created_utc,
    score: p.score,
    num_comments: p.num_comments,
    stickied: p.stickied || false,
  }));
}

function parseFeed(xml, limit = 20) {
  const items = [];
  const blocks = xml.match(/<(item|entry)[\s>][\s\S]*?<\/\1>/gi) || [];
  for (const b of blocks.slice(0, limit)) {
    const title = stripHtml((b.match(/<title[^>]*>([\s\S]*?)<\/title>/i) || [])[1]);
    const linkMatch =
      b.match(/<link[^>]+rel=["']alternate["'][^>]+href=["']([^"']+)["']/i) ||
      b.match(/<link[^>]+href=["']([^"']+)["']/i) ||
      b.match(/<link[^>]*>([\s\S]*?)<\/link>/i);
    const link = linkMatch ? stripHtml(linkMatch[1]) : "";
    const dateRaw = (b.match(/<(pubDate|published|updated)[^>]*>([\s\S]*?)<\/\1>/i) || [])[2];
    const desc = stripHtml((b.match(/<(summary|description|content)[^>]*>([\s\S]*?)<\/\1>/i) || [])[2]);
    if (title && link) {
      items.push({ title, url: link.replace(/^http:\/\//, "https://"), posted: toIsoDate(stripHtml(dateRaw)), desc });
    }
  }
  return items;
}

function mergeWire(items) {
  const now = new Date();
  const seen = now.toISOString();
  const day = istDay(now);
  const dir = path.join(ROOT, "data", "wire");
  fs.mkdirSync(dir, { recursive: true });
  const filePath = path.join(dir, `${day}.json`);
  const lst = fs.existsSync(filePath) ? JSON.parse(fs.readFileSync(filePath, "utf8")) : [];
  const pos = new Map(lst.map((x, i) => [x.id, i]));
  const canonPos = new Map();
  lst.forEach((x, i) => {
    const ck = canonicalUrl(x.url);
    if (ck && !canonPos.has(ck)) canonPos.set(ck, i);
  });
  let added = 0;

  for (const it of items) {
    const url = safeHttps(it?.url);
    if (!it?.title || !url) continue;
    const kindRaw = String(it.kind || "news").toLowerCase();
    const x = {
      id: hid(url),
      title: String(it.title).trim().slice(0, 260),
      url,
      kind: KINDS.has(kindRaw) ? kindRaw : "news",
      source: String(it.source || "").trim().slice(0, 60),
      source_url: safeHttps(it.source_url),
      posted: String(it.posted || "").trim().slice(0, 25),
      score: toNum(it.score),
      comments: toNum(it.comments),
      note: String(it.note || "").trim().slice(0, 220),
      seen,
    };
    const ck = canonicalUrl(url);
    const matchIdx = pos.has(x.id) ? pos.get(x.id) : (ck && canonPos.has(ck) ? canonPos.get(ck) : -1);
    if (matchIdx !== -1) {
      const old = lst[matchIdx];
      for (const k of ["score", "comments"]) {
        if (x[k] !== null) old[k] = Math.max(old[k] || 0, x[k]);
      }
      if (x.note && !old.note) old.note = x.note;
      if (x.posted && !old.posted) old.posted = x.posted;
    } else {
      const idx = lst.length;
      pos.set(x.id, idx);
      if (ck) canonPos.set(ck, idx);
      lst.push(x);
      added++;
    }
  }

  lst.sort((a, b) => String(b.posted || b.seen).localeCompare(String(a.posted || a.seen)));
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

  const by = {};
  for (const x of lst) by[x.kind] = (by[x.kind] || 0) + 1;
  console.log(`${added} new headlines in data/wire/${day}.json (${lst.length} today: ${JSON.stringify(by)})`);
}

function mergeFeed(items, via = "Claude") {
  const now = new Date();
  const seen = now.toISOString();
  const day = istDay(now);
  const dir = path.join(ROOT, "data", "feed");
  fs.mkdirSync(dir, { recursive: true });
  const filePath = path.join(dir, `${day}.json`);
  const lst = fs.existsSync(filePath) ? JSON.parse(fs.readFileSync(filePath, "utf8")) : [];
  const pos = new Map(lst.map((x, i) => [x.id, i]));
  let added = 0;

  for (const it of items) {
    if (!it || !it.title) continue;
    const url = safeHttps(it.url);
    const sigNum = Number(it.signal);
    const x = {
      id: hid(url || it.title),
      title: String(it.title).trim().slice(0, 240),
      url,
      source: String(it.source || ""),
      region: String(it.region || ""),
      date: String(it.date || ""),
      summary: String(it.summary || "").slice(0, 600),
      why: String(it.why || "").slice(0, 300),
      tags: Array.isArray(it.tags) ? it.tags.map(String).slice(0, 5) : [],
      signal: Number.isFinite(sigNum) ? sigNum : 0,
      beat: String(it.beat || ""),
      via,
      seen,
    };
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
  console.log(`${added} new stories added to data/feed/${day}.json (${lst.length} total that day)`);
}

function recentEnough(iso, maxHours = 72) {
  if (!iso) return false;
  const t = Date.parse(iso);
  return Number.isFinite(t) && Date.now() - t <= maxHours * 3600 * 1000;
}

async function fetchLiveWire() {
  const sinceSec = Math.floor(Date.now() / 1000) - 48 * 3600;
  const collected = [];
  const tasks = [
    ["Reddit (r/*)", async () => {
      // Priority: 1) Official Reddit OAuth (if creds set), 2) Arctic Shift archive, 3) HN-surfaced Reddit threads.
      if (REDDIT_CLIENT_ID && REDDIT_CLIENT_SECRET) {
        try {
          const token = await redditToken();
          const out = [];
          for (const sub of REDDIT_SUBS) {
            const posts = await subredditNew(sub, token, 25);
            for (const p of posts) {
              if (!p || p.stickied) continue;
              if (!AI_RE.test(`${p.title} ${p.selftext || ""}`)) continue;
              out.push({
                title: p.title,
                url: `https://www.reddit.com${p.permalink}`,
                kind: "reddit",
                source: `r/${sub}`,
                source_url: `https://www.reddit.com/r/${sub}/`,
                posted: new Date((p.created_utc || Date.now() / 1000) * 1000).toISOString(),
                score: p.score,
                comments: p.num_comments,
                note: p.selftext ? p.selftext.replace(/\s+/g, " ").slice(0, 180) : "",
              });
            }
          }
          if (out.length) return out.slice(0, 30);
        } catch (err) {
          console.log(`      Reddit OAuth unavailable (${err.message}); trying fallbacks`);
        }
      }
      try {
        const out = [];
        for (const sub of REDDIT_SUBS) {
          const posts = await arcticSubredditNew(sub, 25);
          for (const p of posts) {
            if (!p || p.stickied) continue;
            if (!AI_RE.test(`${p.title} ${p.selftext || ""}`)) continue;
            out.push({
              title: p.title,
              url: `https://www.reddit.com${p.permalink}`,
              kind: "reddit",
              source: `r/${sub}`,
              source_url: `https://www.reddit.com/r/${sub}/`,
              posted: new Date((p.created_utc || Date.now() / 1000) * 1000).toISOString(),
              score: p.score,
              comments: p.num_comments,
              note: p.selftext ? p.selftext.replace(/\s+/g, " ").slice(0, 180) : "",
            });
          }
        }
        if (out.length) return out.slice(0, 30);
      } catch (err) {
        console.log(`      Arctic Shift unavailable (${err.message}); using HN-surfaced Reddit threads`);
      }
      return redditViaHn(30, 40);
    }],
    ["Hacker News (front)", async () => {
      const j = JSON.parse(await getText("https://hn.algolia.com/api/v1/search?tags=front_page&hitsPerPage=30"));
      return (j.hits || [])
        .filter((h) => AI_RE.test(`${h.title} ${h.url || ""}`))
        .slice(0, 12)
        .map((h) => ({
          title: h.title,
          url: `https://news.ycombinator.com/item?id=${h.objectID}`,
          kind: "forum",
          source: "Hacker News",
          source_url: "https://news.ycombinator.com/",
          posted: h.created_at,
          score: h.points,
          comments: h.num_comments,
          note: h.url ? `link: ${h.url}` : "",
        }));
    }],
    ["Hacker News (AI)", async () => {
      const seenIds = new Set();
      const hits = [];
      for (const q of ["agent", "Claude", "OpenAI", "DeepSeek", "LLM", "Gemini"]) {
        const j = JSON.parse(await getText(`https://hn.algolia.com/api/v1/search?query=${encodeURIComponent(q)}&tags=story&numericFilters=created_at_i>${sinceSec}&hitsPerPage=10`));
        for (const h of j.hits || []) {
          if (seenIds.has(h.objectID)) continue;
          seenIds.add(h.objectID);
          if ((h.points || 0) >= 20 || /^Show HN:/i.test(h.title || "")) hits.push(h);
        }
      }
      hits.sort((a, b) => (b.points || 0) - (a.points || 0));
      return hits.slice(0, 16).map((h) => ({
        title: h.title,
        url: `https://news.ycombinator.com/item?id=${h.objectID}`,
        kind: "forum",
        source: "Hacker News",
        source_url: "https://news.ycombinator.com/",
        posted: h.created_at,
        score: h.points,
        comments: h.num_comments,
        note: h.url ? `link: ${h.url}` : "",
      }));
    }],
    ["arXiv cs.MA", async () => {
      const items = parseFeed(await getText("https://export.arxiv.org/api/query?search_query=cat:cs.MA&sortBy=submittedDate&sortOrder=descending&max_results=15"), 15);
      return items.filter((x) => recentEnough(x.posted, 96)).slice(0, 8).map((x) => ({
        title: x.title,
        url: x.url.replace(/v\d+$/, ""),
        kind: "paper",
        source: "arXiv cs.MA",
        source_url: "https://arxiv.org/list/cs.MA/new",
        posted: x.posted.slice(0, 10),
        note: x.desc.slice(0, 180),
      }));
    }],
    ["arXiv cs.AI", async () => {
      const items = parseFeed(await getText("https://export.arxiv.org/api/query?search_query=cat:cs.AI&sortBy=submittedDate&sortOrder=descending&max_results=20"), 20);
      return items.filter((x) => recentEnough(x.posted, 96) && AI_RE.test(x.title)).slice(0, 10).map((x) => ({
        title: x.title,
        url: x.url.replace(/v\d+$/, ""),
        kind: "paper",
        source: "arXiv cs.AI",
        source_url: "https://arxiv.org/list/cs.AI/new",
        posted: x.posted.slice(0, 10),
        note: x.desc.slice(0, 180),
      }));
    }],
    ["Hugging Face papers", async () => {
      const j = JSON.parse(await getText("https://huggingface.co/api/daily_papers?limit=20"));
      return (j || [])
        .filter((x) => AI_RE.test(`${x.title || ""} ${x.paper?.summary || ""}`))
        .slice(0, 8)
        .map((x) => ({
          title: x.title || x.paper?.title,
          url: `https://huggingface.co/papers/${x.paper?.id}`,
          kind: "paper",
          source: "Hugging Face papers",
          source_url: "https://huggingface.co/papers",
          posted: (x.publishedAt || "").slice(0, 10),
          score: x.paper?.upvotes,
          comments: x.numComments,
          note: String(x.paper?.summary || "").replace(/\s+/g, " ").slice(0, 180),
        }));
    }],
    ["Hugging Face blog", async () => {
      return parseFeed(await getText("https://huggingface.co/blog/feed.xml"), 10)
        .filter((x) => recentEnough(x.posted, 144))
        .slice(0, 5)
        .map((x) => ({
          title: x.title,
          url: x.url,
          kind: "blog",
          source: "Hugging Face",
          source_url: "https://huggingface.co/blog",
          posted: x.posted,
          note: x.desc.slice(0, 180),
        }));
    }],
    ["OpenAI", async () => {
      return parseFeed(await getText("https://openai.com/blog/rss.xml"), 10)
        .filter((x) => recentEnough(x.posted, 96))
        .slice(0, 6)
        .map((x) => ({
          title: x.title,
          url: x.url,
          kind: "news",
          source: "OpenAI",
          source_url: "https://openai.com/news/",
          posted: x.posted,
          note: x.desc.slice(0, 180),
        }));
    }],
    ["Google DeepMind", async () => {
      return parseFeed(await getText("https://deepmind.google/blog/rss.xml"), 10)
        .filter((x) => recentEnough(x.posted, 96))
        .slice(0, 5)
        .map((x) => ({
          title: x.title,
          url: x.url,
          kind: "news",
          source: "Google DeepMind",
          source_url: "https://deepmind.google/blog/",
          posted: x.posted,
          note: x.desc.slice(0, 180),
        }));
    }],
    ["Simon Willison", async () => {
      return parseFeed(await getText("https://simonwillison.net/atom/everything/"), 15)
        .filter((x) => recentEnough(x.posted, 72))
        .slice(0, 5)
        .map((x) => ({
          title: x.title,
          url: x.url,
          kind: "blog",
          source: "Simon Willison",
          source_url: "https://simonwillison.net/",
          posted: x.posted,
          note: x.desc.slice(0, 180),
        }));
    }],
    ["GitHub trending", async () => {
      const html = await getText("https://github.com/trending");
      const rows = html.match(/<article class="Box-row">[\s\S]*?<\/article>/g) || [];
      const day = istDay();
      return rows
        .map((r) => {
          const m = r.match(/<h2[^>]*>[\s\S]*?href="\/([^"#?]+)"/);
          const desc = stripHtml((r.match(/<p class="col-9[^"]*">([\s\S]*?)<\/p>/) || [])[1]);
          const stars = Number(stripHtml((r.match(/stargazers"[^>]*>([\s\S]*?)<\/a>/) || [])[1]).replace(/,/g, ""));
          const today = (r.match(/([\d,]+)\s+stars\s+today/) || [])[1];
          const repo = m ? m[1].trim() : "";
          return {
            title: desc ? `${repo}: ${desc}` : repo,
            url: `https://github.com/${repo}`,
            kind: "repo",
            source: "GitHub trending",
            source_url: "https://github.com/trending",
            posted: day,
            score: Number.isFinite(stars) && stars > 0 ? stars : null,
            note: today ? `+${today} stars today.` : "",
          };
        })
        .filter((x) => x.url !== "https://github.com/" && AI_RE.test(x.title))
        .slice(0, 10);
    }],
    ["QbitAI 量子位", async () => {
      return parseFeed(await getText("https://www.qbitai.com/feed"), 15)
        .filter((x) => recentEnough(x.posted, 48))
        .slice(0, 6)
        .map((x) => ({
          title: x.title,
          url: x.url,
          kind: "blog",
          source: "QbitAI 量子位",
          source_url: "https://www.qbitai.com/",
          posted: x.posted,
          note: x.desc.slice(0, 180),
        }));
    }],
  ];

  await Promise.all(
    tasks.map(async ([name, fn]) => {
      try {
        const res = await fn();
        console.log(`OK   ${name}: ${res.length}`);
        collected.push(...res);
      } catch (err) {
        console.log(`WARN ${name}: ${err.message}`);
      }
    })
  );

  if (!collected.length) {
    throw new Error("No live items fetched from any source.");
  }
  const { items: deduped, removed } = dedupItems(collected);
  if (removed > 0) console.log(`Dedup merged ${removed} duplicate headline(s) across sources`);
  mergeWire(deduped);
}

const args = process.argv.slice(2);
const wireIdx = args.indexOf("--wire");
const feedIdx = args.indexOf("--feed");
const viaIdx = args.indexOf("--via");

const readJson = (p) => JSON.parse(fs.readFileSync(p, "utf8").replace(/^\uFEFF/, ""));
if (wireIdx !== -1 && args[wireIdx + 1]) {
  mergeWire(readJson(args[wireIdx + 1]));
} else if (feedIdx !== -1 && args[feedIdx + 1]) {
  const via = viaIdx !== -1 && args[viaIdx + 1] ? args[viaIdx + 1] : "Claude";
  mergeFeed(readJson(args[feedIdx + 1]), via);
} else {
  await fetchLiveWire();
}
