#!/usr/bin/env python3
"""Merge a batch of stories into the Deepwire feed (same format as the Apps Script).

Usage: python3 tools/add_feed.py stories.json [--via Claude]
stories.json: [{"title","url","source","date","region","summary","why","tags","signal","beat"}, ...]

Writes data/feed/<IST date>.json (deduped by id, newest first) and data/feed/index.json.
Prints how many stories were new.
"""
import hashlib, json, sys, os
from datetime import datetime, timezone, timedelta

IST = timezone(timedelta(hours=5, minutes=30))
ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))


def hid(s):
    return hashlib.md5(str(s).encode("utf-8")).hexdigest()[:12]


def clean(it, via, seen):
    url = str(it.get("url") or "")
    url = url if url.startswith("https://") else ""
    try:
        sig = float(it.get("signal") or 0)
    except (TypeError, ValueError):
        sig = 0
    return {
        "id": hid(url or it["title"]), "title": str(it["title"])[:240], "url": url,
        "source": str(it.get("source") or ""), "region": str(it.get("region") or ""),
        "date": str(it.get("date") or ""), "summary": str(it.get("summary") or "")[:600],
        "why": str(it.get("why") or "")[:300],
        "tags": [str(t) for t in (it.get("tags") or [])][:5] if isinstance(it.get("tags"), list) else [],
        "signal": sig, "beat": str(it.get("beat") or ""), "via": via, "seen": seen,
    }


def main():
    args = sys.argv[1:]
    via = "Claude"
    if "--via" in args:
        via = args[args.index("--via") + 1]
    items = json.load(open(args[0], encoding="utf-8"))
    now = datetime.now(timezone.utc)
    seen = now.isoformat().replace("+00:00", "Z")
    day = now.astimezone(IST).strftime("%Y-%m-%d")
    feed_dir = os.path.join(ROOT, "data", "feed")
    os.makedirs(feed_dir, exist_ok=True)
    path = os.path.join(feed_dir, day + ".json")
    lst = json.load(open(path, encoding="utf-8")) if os.path.exists(path) else []
    pos = {x["id"]: i for i, x in enumerate(lst)}
    new = 0
    for it in items:
        if not it or not it.get("title"):
            continue
        x = clean(it, via, seen)
        if x["id"] in pos:
            old = lst[pos[x["id"]]]
            old["signal"] = max(old.get("signal") or 0, x["signal"])
            if via not in old.get("via", ""):
                old["via"] = (old.get("via") or "") + " + " + via
        else:
            pos[x["id"]] = len(lst)
            lst.append(x)
            new += 1
    lst.sort(key=lambda x: str(x.get("seen")), reverse=True)
    json.dump(lst, open(path, "w", encoding="utf-8"), ensure_ascii=False, separators=(",", ":"))

    ipath = os.path.join(feed_dir, "index.json")
    index = json.load(open(ipath, encoding="utf-8")) if os.path.exists(ipath) else {"days": []}
    index.setdefault("days", [])
    row = next((r for r in index["days"] if r["d"] == day), None)
    if row:
        row["n"] = len(lst)
    else:
        index["days"].append({"d": day, "n": len(lst)})
    index["days"].sort(key=lambda r: r["d"], reverse=True)
    index["updated"] = seen
    json.dump(index, open(ipath, "w", encoding="utf-8"), separators=(",", ":"))
    print(f"{new} new stories added to data/feed/{day}.json ({len(lst)} total that day)")


if __name__ == "__main__":
    main()
