// Cross-source URL canonicalization & fuzzy topic deduplication
// Inspired by Horizon's src/processing/deduplication.py (zero dependencies).

const TRACKING_PARAMS = new Set([
  "_ga", "_gl", "dclid", "fbclid", "gclid", "igshid", "li_fat_id",
  "mc_cid", "mc_eid", "msclkid", "ttclid", "twclid", "vero_id",
  "ref", "ref_src", "source", "s", "t",
]);

const STOPWORDS = new Set([
  "the", "a", "an", "and", "or", "but", "in", "on", "at", "to", "for", "of",
  "with", "by", "from", "as", "is", "are", "was", "were", "be", "been", "being",
  "that", "this", "these", "those", "it", "its", "how", "why", "what", "when",
  "where", "who", "did", "does", "do", "has", "have", "had", "can", "will",
  "just", "now", "new", "into", "over", "after", "about", "more", "than",
  "via", "your", "our", "my", "you", "we", "they", "their", "not", "no",
  "show", "hn", "ask", "tell", "pdf", "video", "thread",
]);

export function canonicalUrl(raw) {
  const s = String(raw || "").trim();
  if (!s || !/^https?:\/\//i.test(s)) return "";
  try {
    const u = new URL(s);
    let host = u.hostname.toLowerCase().replace(/^www\./, "");
    if (host === "old.reddit.com" || host === "np.reddit.com") host = "reddit.com";
    if (host === "mobile.twitter.com" || host === "twitter.com") host = "x.com";

    // Unify arXiv & Hugging Face Papers to a single canonical key
    const arxivMatch =
      (host === "arxiv.org" && u.pathname.match(/^\/(?:abs|pdf|html)\/(\d{4}\.\d{4,5})(?:v\d+)?(?:\.pdf)?$/i)) ||
      (host === "huggingface.co" && u.pathname.match(/^\/papers\/(\d{4}\.\d{4,5})(?:v\d+)?$/i));
    if (arxivMatch) return `arxiv:${arxivMatch[1]}`;

    // Keep GitHub repo URLs normalized without trailing .git / slash
    let pathname = u.pathname.replace(/\/+$/, "") || "/";
    if (host === "github.com") pathname = pathname.toLowerCase().replace(/\.git$/, "");

    const kept = [];
    for (const [k, v] of u.searchParams.entries()) {
      const kl = k.toLowerCase();
      if (kl.startsWith("utm_") || TRACKING_PARAMS.has(kl)) continue;
      kept.push(`${kl}=${v}`);
    }
    kept.sort();
    return `${host}${pathname}${kept.length ? "?" + kept.join("&") : ""}`;
  } catch {
    return s.toLowerCase().replace(/#.*$/, "").replace(/\/+$/, "");
  }
}

export function extractTargetUrl(item) {
  const note = String(item?.note || "");
  const m = note.match(/^(?:link|url):\s*(https?:\/\/\S+)/i);
  return m ? m[1] : "";
}

export function titleTokens(title) {
  return new Set(
    String(title || "")
      .toLowerCase()
      .replace(/[^\p{L}\p{N}\s]+/gu, " ")
      .split(/\s+/)
      .filter((w) => w.length >= 3 && !STOPWORDS.has(w))
  );
}

export function titleSimilarity(a, b) {
  const ta = titleTokens(a);
  const tb = titleTokens(b);
  if (ta.size < 3 || tb.size < 3) return 0;
  let inter = 0;
  for (const w of ta) if (tb.has(w)) inter++;
  const union = ta.size + tb.size - inter;
  const jaccard = union ? inter / union : 0;
  const overlap = inter / Math.min(ta.size, tb.size);
  // Require at least 3 shared meaningful tokens to avoid short-title false positives
  if (inter < 3) return 0;
  return Math.max(jaccard, overlap >= 0.75 ? overlap * 0.85 : 0);
}

const SOURCE_PRIORITY = { news: 6, paper: 5, blog: 4, repo: 3, reddit: 2, forum: 1 };

function pickPrimary(a, b) {
  const pa = SOURCE_PRIORITY[a.kind] || 0;
  const pb = SOURCE_PRIORITY[b.kind] || 0;
  if (pa !== pb) return pa > pb ? [a, b] : [b, a];
  const sa = (a.score || 0) + (a.note ? 10 : 0);
  const sb = (b.score || 0) + (b.note ? 10 : 0);
  return sa >= sb ? [a, b] : [b, a];
}

function mergeTwo(a, b) {
  const [primary, dup] = pickPrimary(a, b);
  const merged = { ...primary };
  for (const k of ["score", "comments"]) {
    if (dup[k] !== null && dup[k] !== undefined) {
      merged[k] = merged[k] !== null && merged[k] !== undefined ? Math.max(merged[k], dup[k]) : dup[k];
    }
  }
  if (!merged.note && dup.note) merged.note = dup.note;
  if (!merged.posted && dup.posted) merged.posted = dup.posted;

  const also = new Set([
    ...(Array.isArray(primary.also_on) ? primary.also_on : []),
    ...(Array.isArray(dup.also_on) ? dup.also_on : []),
  ]);
  if (dup.source && dup.source !== merged.source) also.add(dup.source);
  if (also.size) merged.also_on = [...also];
  return merged;
}

/**
 * Deduplicate items by canonical URL (including target link in HN note + arXiv/HF id)
 * and fuzzy title similarity. Returns { items, removed }.
 */
export function dedupItems(items, threshold = 0.58) {
  const out = [];
  const keyIndex = new Map();
  let removed = 0;

  for (const raw of items) {
    if (!raw || !raw.title) continue;
    const keys = [canonicalUrl(raw.url), canonicalUrl(extractTargetUrl(raw))].filter(Boolean);

    // 1. Exact canonical URL match
    let matchIdx = -1;
    for (const k of keys) {
      if (keyIndex.has(k)) {
        matchIdx = keyIndex.get(k);
        break;
      }
    }

    // 2. Fuzzy title match (skip GitHub trending repos with very distinct owners/names)
    if (matchIdx === -1 && raw.kind !== "repo") {
      for (let i = 0; i < out.length; i++) {
        if (out[i].kind === "repo") continue;
        if (titleSimilarity(raw.title, out[i].title) >= threshold) {
          matchIdx = i;
          break;
        }
      }
    }

    if (matchIdx !== -1) {
      const merged = mergeTwo(out[matchIdx], raw);
      out[matchIdx] = merged;
      for (const k of keys) keyIndex.set(k, matchIdx);
      removed++;
    } else {
      const idx = out.length;
      out.push({ ...raw });
      for (const k of keys) keyIndex.set(k, idx);
    }
  }

  return { items: out, removed };
}
