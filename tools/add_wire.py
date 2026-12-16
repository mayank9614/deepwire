#!/usr/bin/env python3
"""Merge source headlines into the Deepwire Wire (the aggregator view).

Usage: python3 tools/add_wire.py wire.json
wire.json: [{"title", "url", "kind", "source", "source_url", "posted", "score", "comments", "note"}, ...]
  kind:       "reddit" | "blog" | "repo" | "paper" | "forum" | "news"
  source:     display name, e.g. "r/LocalLLaMA", "Simon Willison", "GitHub trending", "Hacker News"
  source_url: link to the source itself (subreddit, blog home, trending page)
  posted:     ISO date or datetime when the post went up (best effort)
  score/comments: numbers if the source shows them (upvotes, stars, points), else omit
  note:       optional one line on what is new or niche about it

Writes data/wire/<IST date>.json (deduped by URL) and data/wire/index.json.
"""
import hashlib, json, os, sys
from datetime import datetime, timezone, timedelta

IST = timezone(timedelta(hours=5, minutes=30))
ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
KINDS = {"reddit", "blog", "repo", "paper", "forum", "news"}


def num(v):
    try:
        return int(float(v))
    except (TypeError, ValueError):
        return None


def main():
    items = json.load(open(sys.argv[1], encoding="utf-8"))
    now = datetime.now(timezone.utc)
    seen = now.isoformat().replace("+00:00", "Z")
    day = now.astimezone(IST).strftime("%Y-%m-%d")
    d = os.path.join(ROOT, "data", "wire")
    os.makedirs(d, exist_ok=True)
    path = os.path.join(d, day + ".json")
    lst = json.load(open(path, encoding="utf-8")) if os.path.exists(path) else []
    pos = {x["id"]: i for i, x in enumerate(lst)}
    new = 0
    for it in items:
        url = str(it.get("url") or "")
        if not it.get("title") or not url.startswith("https://"):
            continue
        kind = str(it.get("kind") or "news").lower()
        x = {
            "id": hashlib.md5(url.encode("utf-8")).hexdigest()[:12],
            "title": str(it["title"])[:260], "url": url,
            "kind": kind if kind in KINDS else "news",
            "source": str(it.get("source") or "")[:60],
            "source_url": str(it.get("source_url") or "") if str(it.get("source_url") or "").startswith("https://") else "",
            "posted": str(it.get("posted") or "")[:25],
            "score": num(it.get("score")), "comments": num(it.get("comments")),
            "note": str(it.get("note") or "")[:220], "seen": seen,
        }
        if x["id"] in pos:  # refresh counts and note, keep first-seen time
            old = lst[pos[x["id"]]]
            for k in ("score", "comments"):
                if x[k] is not None:
                    old[k] = max(old.get(k) or 0, x[k])
            if x["note"] and not old.get("note"):
                old["note"] = x["note"]
        else:
            pos[x["id"]] = len(lst)
            lst.append(x)
            new += 1
    lst.sort(key=lambda x: (x.get("posted") or x["seen"]), reverse=True)
    json.dump(lst, open(path, "w", encoding="utf-8"), ensure_ascii=False, separators=(",", ":"))

    ipath = os.path.join(d, "index.json")
    index = json.load(open(ipath, encoding="utf-8")) if os.path.exists(ipath) else {"days": []}
    row = next((r for r in index.setdefault("days", []) if r["d"] == day), None)
    if row:
        row["n"] = len(lst)
    else:
        index["days"].append({"d": day, "n": len(lst)})
    index["days"].sort(key=lambda r: r["d"], reverse=True)
    index["updated"] = seen
    json.dump(index, open(ipath, "w", encoding="utf-8"), separators=(",", ":"))
    by = {}
    for x in lst:
        by[x["kind"]] = by.get(x["kind"], 0) + 1
    print(f"{new} new headlines in data/wire/{day}.json ({len(lst)} today: {by})")


if __name__ == "__main__":
    main()
