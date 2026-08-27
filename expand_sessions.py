#!/usr/bin/env python3
"""Expand hockey.ics into the concrete session list the team page renders.

The .ics carries recurring events as RRULEs for calendar clients to expand.
The web page needs one row per actual skate, so this flattens the window.

Session ids are sha1(rink|start|title) -- stable across rebuilds, which is what
lets the RSVPs in D1 survive the window rolling forward.

Usage: python3 expand_sessions.py hockey.ics sessions.json [days]
Requires python-dateutil (RRULE handling is not worth hand-rolling).
"""
import hashlib
import json
import re
import sys
from datetime import datetime, timedelta, timezone
from zoneinfo import ZoneInfo

from dateutil.rrule import rrulestr

ET = ZoneInfo("America/New_York")

SLUGS = {
    "Miami Ice Arena": "miami",
    "Pines Ice Arena": "pines",
    "Pines Ice Arena 40+": "pines",
    "Panthers IceDen": "iceden",
    "Baptist Health IcePlex": "iceplex",
}


def classify(title, rink):
    t = title.lower()
    if "cancel" in t:
        return "cancelled", "Cancelled"
    if "stick" in t and "puck" in t:
        return "stick", "Stick & Puck"
    if "father" in t:
        return "family", "Father & Son"
    if "clinic" in t:
        return "clinic", "Clinic"
    if "open" in t or "pick" in t:
        return "open", "Open / Pickup"
    if "league" in t or " vs" in t or rink.endswith("40+"):
        return "league", "League"
    return "other", "Session"


def parse_dt(line):
    params, val = line.split(":", 1)
    val = val.strip()
    if val.endswith("Z"):
        return (datetime.strptime(val, "%Y%m%dT%H%M%SZ")
                .replace(tzinfo=timezone.utc).astimezone(ET))
    if "VALUE=DATE" in params or len(val) == 8:
        return datetime.strptime(val, "%Y%m%d").replace(tzinfo=ET)
    return datetime.strptime(val, "%Y%m%dT%H%M%S").replace(tzinfo=ET)


def main():
    ics_path = sys.argv[1] if len(sys.argv) > 1 else "hockey.ics"
    out_path = sys.argv[2] if len(sys.argv) > 2 else "sessions.json"
    days = int(sys.argv[3]) if len(sys.argv) > 3 else 42

    text = re.sub(r"\r?\n[ \t]", "",
                  open(ics_path, encoding="utf-8", errors="replace").read())
    start_of_today = datetime.now(ET).replace(hour=0, minute=0, second=0, microsecond=0)
    horizon = start_of_today + timedelta(days=days)

    occurrences = []
    for block in re.findall(r"BEGIN:VEVENT\r?\n(.*?)\r?\nEND:VEVENT", text, re.S):
        lines = block.split("\n")

        def field(key):
            return next((l for l in lines
                         if l.split(":")[0].split(";")[0] == key), None)

        ds, de, sm, rr = field("DTSTART"), field("DTEND"), field("SUMMARY"), field("RRULE")
        if not ds or not sm:
            continue
        first = parse_dt(ds)
        dur = (parse_dt(de) - first) if de else timedelta(hours=1)
        summary = sm.split(":", 1)[1].strip()
        if rr:
            try:
                for dt in rrulestr(rr.split(":", 1)[1], dtstart=first):
                    if dt > horizon:
                        break
                    if dt >= start_of_today:
                        occurrences.append((dt, dur, summary))
            except ValueError as exc:
                print(f"  skipped unparseable RRULE ({exc})", file=sys.stderr)
        elif start_of_today <= first <= horizon:
            occurrences.append((first, dur, summary))

    sessions, seen = [], set()
    for start, dur, summary in sorted(occurrences):
        m = re.match(r"\[([^\]]+)\]\s*(.*)", summary)
        if not m:
            continue
        rink_full, title = m.group(1), m.group(2).strip()
        slug = SLUGS.get(rink_full)
        if not slug:
            print(f"  unknown rink prefix: {rink_full}", file=sys.stderr)
            continue
        tkey, tlabel = classify(title, rink_full)
        if rink_full.endswith("40+") and tkey in ("league", "other"):
            title = "40+ League — " + title
        sid = hashlib.sha1(
            f"{slug}|{start.isoformat()}|{title}".encode()).hexdigest()[:12]
        if sid in seen:      # same rink, same minute, same name: one row is enough
            continue
        seen.add(sid)
        sessions.append({
            "id": sid,
            "iso": start.strftime("%Y-%m-%dT%H:%M"),
            "mins": int(dur.total_seconds() // 60),
            "rink": rink_full.replace(" 40+", ""),
            "slug": slug,
            "title": title,
            "tkey": tkey,
            "tlabel": tlabel,
        })

    if not sessions:
        sys.exit("no sessions expanded -- refusing to write an empty schedule")

    payload = {
        "generated": datetime.now(ET).strftime("%Y-%m-%dT%H:%M"),
        "windowStart": start_of_today.strftime("%Y-%m-%d"),
        "windowEnd": horizon.strftime("%Y-%m-%d"),
        "sessions": sessions,
    }
    with open(out_path, "w", encoding="utf-8") as fh:
        json.dump(payload, fh, separators=(",", ":"))

    by_rink = {}
    for s in sessions:
        by_rink[s["slug"]] = by_rink.get(s["slug"], 0) + 1
    print(f"wrote {out_path}: {len(sessions)} sessions over {days} days")
    for slug, n in sorted(by_rink.items(), key=lambda kv: -kv[1]):
        print(f"  {n:4d}  {slug}")


if __name__ == "__main__":
    main()
