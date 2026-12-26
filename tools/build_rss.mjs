#!/usr/bin/env node
// Generate feed.xml (RSS 2.0) from the latest curated Deepwire Digest stories.
// Served live at https://mayank9614.github.io/deepwire/feed.xml
//
// Usage: node tools/build_rss.mjs [--days 4] [--max 50]

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.dirname(path.dirname(path.resolve(fileURLToPath(import.meta.url))));
const SITE_URL = "https://mayank9614.github.io/deepwire/";
const FEED_URL = "https://mayank9614.github.io/deepwire/feed.xml";

function xmlEsc(s) {
  return String(s ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function toRfc822(raw) {
  const t = Date.parse(raw);
  return Number.isFinite(t) ? new Date(t).toUTCString() : new Date().toUTCString();
}

function parseArg(flag, fallback) {
  const i = process.argv.indexOf(flag);
  return i !== -1 && process.argv[i + 1] ? Number(process.argv[i + 1]) || fallback : fallback;
}

function main() {
  const maxDays = parseArg("--days", 4);
  const maxItems = parseArg("--max", 50);

  const indexPath = path.join(ROOT, "data", "feed", "index.json");
  if (!fs.existsSync(indexPath)) {
    throw new Error("data/feed/index.json not found");
  }
  const index = JSON.parse(fs.readFileSync(indexPath, "utf8"));
  const days = (index.days || []).map((r) => r.d).sort().reverse().slice(0, maxDays);

  const seen = new Set();
  const stories = [];
  for (const d of days) {
    const p = path.join(ROOT, "data", "feed", `${d}.json`);
    if (!fs.existsSync(p)) continue;
    const lst = JSON.parse(fs.readFileSync(p, "utf8"));
    for (const s of lst) {
      if (!s || !s.title || !s.url) continue;
      const id = s.id || s.url;
      if (seen.has(id)) continue;
      seen.add(id);
      stories.push(s);
    }
  }

  stories.sort((a, b) => {
    const ta = Date.parse(a.seen || a.date || 0) || 0;
    const tb = Date.parse(b.seen || b.date || 0) || 0;
    if (Math.abs(tb - ta) > 12 * 3600 * 1000) return tb - ta;
    return (b.signal || 0) - (a.signal || 0) || tb - ta;
  });

  const top = stories.slice(0, maxItems);
  const lastBuild = toRfc822(index.updated || (top[0] && (top[0].seen || top[0].date)));

  const itemsXml = top
    .map((s) => {
      const descParts = [
        s.summary ? `<p>${xmlEsc(s.summary)}</p>` : "",
        s.why ? `<p><strong>Why it matters:</strong> ${xmlEsc(s.why)}</p>` : "",
        `<p><small>${[
          s.source ? `Source: ${xmlEsc(s.source)}` : "",
          s.beat ? `Beat: ${xmlEsc(s.beat)}` : "",
          s.signal ? `Signal: ${xmlEsc(s.signal)}/10` : "",
          s.via ? `via ${xmlEsc(s.via)}` : "",
        ].filter(Boolean).join(" · ")}</small></p>`,
      ].filter(Boolean).join("");

      const cats = [s.beat, ...(Array.isArray(s.tags) ? s.tags : [])]
        .filter(Boolean)
        .slice(0, 5)
        .map((c) => `      <category>${xmlEsc(c)}</category>`)
        .join("\n");

      return `    <item>
      <title>${xmlEsc(s.title)}</title>
      <link>${xmlEsc(s.url)}</link>
      <guid isPermaLink="false">deepwire-${xmlEsc(s.id || s.url)}</guid>
      <pubDate>${xmlEsc(toRfc822(s.seen || s.date))}</pubDate>
${cats ? cats + "\n" : ""}      <description>${xmlEsc(descParts)}</description>
    </item>`;
    })
    .join("\n");

  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:atom="http://www.w3.org/2005/Atom">
  <channel>
    <title>Deepwire — AI Research, Agents &amp; Community Intelligence</title>
    <link>${SITE_URL}</link>
    <atom:link href="${FEED_URL}" rel="self" type="application/rss+xml"/>
    <description>Autonomous twice-daily AI briefing covering frontier labs, arXiv &amp; Hugging Face papers, trending repos, Hacker News, and AI subreddits.</description>
    <language>en-us</language>
    <lastBuildDate>${lastBuild}</lastBuildDate>
    <ttl>360</ttl>
${itemsXml}
  </channel>
</rss>
`;

  const outPath = path.join(ROOT, "feed.xml");
  fs.writeFileSync(outPath, xml, "utf8");
  console.log(`Generated feed.xml with ${top.length} stories from ${days.length} day(s)`);
}

main();
