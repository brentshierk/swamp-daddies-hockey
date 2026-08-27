#!/usr/bin/env python3
"""Aggregate South Florida adult-hockey sessions from 4 rinks into one .ics feed.

Google-Calendar rinks are passed through verbatim (RRULEs and all) so the
calendar client expands recurrences. DaySmart rinks expose concrete instances,
so those are synthesized from their JSON API.

Usage: python3 build_calendar.py [out.ics]
"""
import html
import json
import re
import sys
import urllib.parse
import urllib.request
from datetime import datetime, timedelta, timezone

UA = {"User-Agent": "Mozilla/5.0 (compatible; adult-hockey-calendar/1.0)"}
PAST_DAYS = 7      # keep a week of history so "what did I miss" still resolves
FUTURE_DAYS = 240

# Rinks whose adult calendar is a public Google Calendar. Already adult-scoped
# by the rink, so no keyword filtering is applied to these.
GOOGLE_RINKS = [
    ("Miami Ice Arena", "14770 SW 26th St, Miami, FL 33185",
     "c_49d27c4528aaa572b42a617f633653b1996d612eec2c17a1e2b1df88041475aa@group.calendar.google.com"),
    ("Pines Ice Arena", "12425 Taft St, Pembroke Pines, FL 33028",
     "hs54h3373rim8kuj7t3tqkdgeg@group.calendar.google.com"),
    ("Pines Ice Arena 40+", "12425 Taft St, Pembroke Pines, FL 33028",
     "6kbdm1atucpoasi3mcr3jmsi6g@group.calendar.google.com"),
]

# Rinks on DaySmart Recreation. sport_id 20 == hockey.
DAYSMART_RINKS = [
    ("Panthers IceDen", "3299 Sportsplex Dr, Coral Springs, FL 33065", "panthers",
     "https://apps.daysmartrecreation.com/dash/x/#/online/panthers/event-registration"),
    ("Baptist Health IcePlex", "501 NE 8th St, Fort Lauderdale, FL 33304", "warmemorial",
     "https://apps.daysmartrecreation.com/dash/x/#/online/warmemorial/event-registration"),
]

# DaySmart carries every sheet of ice, youth through pro. Keep adult sessions,
# then drop anything the youth patterns claim (catches "PDL Elite Skills Clinic
# - 10U/13U", which the ADULT list would otherwise pull in on "clinic").
ADULT = re.compile(r"""
    adult | stick \s* (&|and|n) \s* puck | pick \s* -? \s* up | pickup | drop \s* -? \s* in
  | open \s+ hockey | father | \b18 \s* \+ | \bover \s* (40|50)\b | \b(40|50) \s* \+
  | \bclinic | \bbeer \s+ league | \bmen'?s\b | \bwomen'?s\b
""", re.I | re.X)
YOUTH = re.compile(r"""
    \b\d{1,2} \s* u\b | \bu \s* \d{1,2}\b | youth | mite | squirt | pee \s* wee | bantam
  | \bjunior | \bjk\b | development \s+ academy | first \s+ shift | hockey \s+ academy
  | \bha \s* - | \bpdl\b | \bcamp\b | learn \s+ to \s+ (play|skate) | \bkids?\b | \bmini\b
  | \bhigh \s+ level\b | private
""", re.I | re.X)


# Housekeeping rows the rinks put on their public calendars: lesson blocks,
# schedule notes, ice-flip markers. Applied to every source. "CANCELLED" is
# deliberately NOT here -- a scratched session is exactly what you want to see.
NOISE = re.compile(r"""
    private \s+ lesson | \btime \s+ change\b | \bice \s+ (flip|change)\b
  | ^\s* (setup|takedown|hold|tbd|tba|reserved|maintenance) \b
  | \bfigure \s+ skat | \bfreestyle\b | \bpublic \s+ skat
""", re.I | re.X)


def drop_goalie_twins(blocks):
    """Collapse the "...Goalies" twin the rinks list beside each skater session.

    Both rows are the same sheet of ice with the same registration link, so the
    goalie row is pure duplication in a browsing calendar. Only dropped when a
    non-goalie session sits at the identical rink and time.
    """
    def field(block, key):
        m = re.search(rf"(?m)^{key}[^:\n]*:(.*)$", block)
        return m.group(1).strip() if m else ""

    keyed = []
    for b in blocks:
        summary = field(b, "SUMMARY")
        rink = re.match(r"\[([^\]]*)\]", summary)
        keyed.append(((rink.group(1) if rink else "", field(b, "DTSTART"),
                       field(b, "DTEND")), summary, b))
    skater_slots = {k for k, summary, _ in keyed if not re.search(r"goalie", summary, re.I)}
    return [b for k, summary, b in keyed
            if not (re.search(r"goalie", summary, re.I) and k in skater_slots)]


def get(url):
    return urllib.request.urlopen(urllib.request.Request(url, headers=UA), timeout=90).read()


def esc(text):
    """Escape a value for an ICS property (RFC 5545 3.3.11)."""
    return (str(text).replace("\\", "\\\\").replace(";", r"\;")
            .replace(",", r"\,").replace("\r\n", r"\n").replace("\n", r"\n"))


def fold(line):
    """Fold a content line to <=75 octets per RFC 5545 3.1."""
    raw = line.encode("utf-8")
    if len(raw) <= 75:
        return line
    out, cur = [], b""
    for ch in re.findall(rb"[\x00-\x7f]|[\xc0-\xff][\x80-\xbf]*", raw):
        if len(cur) + len(ch) > (75 if not out else 74):
            out.append(cur)
            cur = b""
        cur += ch
    out.append(cur)
    return "\r\n ".join(p.decode("utf-8") for p in out)


def strip_html(s):
    if not s:
        return ""
    s = re.sub(r"(?i)<\s*li[^>]*>", "\n- ", s)
    s = re.sub(r"(?i)<\s*br\s*/?>|<\s*/\s*(p|div|ul|ol|tr|h[1-6])\s*>", "\n", s)
    s = re.sub(r"<[^>]+>", " ", s)
    s = html.unescape(s).replace("\xa0", " ")
    s = re.sub(r"[ \t]+", " ", s)
    return re.sub(r"\n\s*\n+", "\n", s).strip()


# --- Google Calendar: pass VEVENTs through so clients expand the RRULEs ------

def unfold(text):
    return re.sub(r"\r?\n[ \t]", "", text)


def still_relevant(block, cutoff):
    """True unless the event provably finished before `cutoff` (YYYYMMDD)."""
    rrule = re.search(r"\nRRULE:(.*)", block)
    if rrule:
        until = re.search(r"UNTIL=(\d{8})", rrule.group(1))
        # No UNTIL means open-ended (or COUNT-bounded, which we can't cheaply
        # evaluate) -- keep it and let the client decide.
        return until.group(1) >= cutoff if until else True
    last = max(re.findall(r"\nDT(?:START|END)[^:]*:(\d{8})", block) or ["00000000"])
    return last >= cutoff


def google_events(rink, location, cal_id, cutoff):
    url = ("https://calendar.google.com/calendar/ical/"
           + urllib.parse.quote(cal_id, safe="") + "/public/basic.ics")
    text = unfold(get(url).decode("utf-8", "replace"))
    slug = re.sub(r"[^a-z0-9]+", "", rink.lower())

    vtimezone = re.search(r"BEGIN:VTIMEZONE.*?END:VTIMEZONE", text, re.S)
    out = []
    for block in re.findall(r"BEGIN:VEVENT\r?\n(.*?)\r?\nEND:VEVENT", text, re.S):
        if not still_relevant("\n" + block, cutoff):
            continue
        title = re.search(r"(?m)^SUMMARY[^:\n]*:(.*)$", block)
        if title and NOISE.search(title.group(1)):
            continue
        lines, seen = [], set()
        for line in block.split("\n"):
            line = line.rstrip("\r")
            key = line.split(":", 1)[0].split(";", 1)[0]
            seen.add(key)
            if key == "SUMMARY":
                val = line.split(":", 1)[1] if ":" in line else ""
                line = f"SUMMARY:[{rink}] {val}"
            elif key == "UID":
                # Namespaced so two rinks can't collide, but stable across runs
                # and shared by a RECURRENCE-ID override and its parent.
                line = f"UID:{line.split(':', 1)[1]}-{slug}"
            lines.append(line)
        if "SUMMARY" not in seen:
            lines.append(f"SUMMARY:[{rink}] Ice time")
        if "LOCATION" not in seen:
            lines.append(f"LOCATION:{esc(location)}")
        out.append("\r\n".join(fold(l) for l in lines))
    return out, (vtimezone.group(0) if vtimezone else None)


# --- DaySmart Recreation: build VEVENTs from the JSON API --------------------

def daysmart_events(rink, location, company, reg_url, start, end):
    events, page = [], 1
    while True:
        q = {
            "page[size]": "200", "page[number]": str(page), "sort": "start",
            "include": "eventType,resource.facility,homeTeam",
            "filter[start_date__gte]": start.strftime("%Y-%m-%d"),
            "filter[start_date__lte]": end.strftime("%Y-%m-%d"),
            "filter[unconstrained]": "1",
            "filter[homeTeam.sport_id__in]": "20",
            "company": company,
        }
        d = json.loads(get("https://api.daysmartrecreation.com/v1/events?"
                           + urllib.parse.urlencode(q)))
        events += d["data"]
        if page >= d["meta"]["page"]["last-page"]:
            break
        page += 1

    out = []
    for row in events:
        a = row["attributes"]
        if a.get("publish") is False:
            continue
        title = (a.get("desc") or "").strip()
        if not title or not ADULT.search(title) or YOUTH.search(title):
            continue
        if NOISE.search(title):
            continue
        if not (a.get("start_gmt") and a.get("end_gmt")):
            continue

        body = []
        cap = a.get("register_capacity")
        if cap:
            body.append(f"Capacity: {cap} skaters")
        body.append(f"Register: {reg_url}")
        blurb = strip_html(a.get("best_description"))
        if blurb:
            body.append("")
            body.append(blurb[:900])

        lines = [
            f"UID:daysmart-{company}-{row['id']}@rinkcal",
            f"DTSTAMP:{datetime.now(timezone.utc):%Y%m%dT%H%M%SZ}",
            f"DTSTART:{a['start_gmt'].replace('-', '').replace(':', '')}Z",
            f"DTEND:{a['end_gmt'].replace('-', '').replace(':', '')}Z",
            f"SUMMARY:[{rink}] {esc(title)}",
            f"LOCATION:{esc(location)}",
            f"DESCRIPTION:{esc(chr(10).join(body))}",
            f"URL:{reg_url}",
        ]
        out.append("\r\n".join(fold(l) for l in lines))
    return out


def main():
    out_path = sys.argv[1] if len(sys.argv) > 1 else "hockey.ics"
    today = datetime.now(timezone.utc)
    start = today - timedelta(days=PAST_DAYS)
    end = today + timedelta(days=FUTURE_DAYS)
    cutoff = start.strftime("%Y%m%d")

    blocks, vtimezone, report = [], None, []
    for rink, loc, cal_id in GOOGLE_RINKS:
        try:
            evs, tz = google_events(rink, loc, cal_id, cutoff)
            blocks += evs
            vtimezone = vtimezone or tz
            report.append(f"  {len(evs):4d}  {rink} (Google Calendar)")
        except Exception as exc:                       # one dead rink != no calendar
            report.append(f"  FAIL  {rink}: {exc}")
    for rink, loc, company, reg in DAYSMART_RINKS:
        try:
            evs = daysmart_events(rink, loc, company, reg, start, end)
            blocks += evs
            report.append(f"  {len(evs):4d}  {rink} (DaySmart)")
        except Exception as exc:
            report.append(f"  FAIL  {rink}: {exc}")

    before = len(blocks)
    blocks = drop_goalie_twins(blocks)
    if before != len(blocks):
        report.append(f"  -{before - len(blocks):3d}  duplicate goalie rows collapsed")

    if not blocks:
        sys.exit("no events fetched from any rink -- refusing to write an empty calendar\n"
                 + "\n".join(report))

    header = ["BEGIN:VCALENDAR", "VERSION:2.0",
           "PRODID:-//south-florida-adult-hockey//aggregated//EN",
           "CALSCALE:GREGORIAN", "METHOD:PUBLISH",
           "X-WR-CALNAME:South Florida Adult Hockey",
           "X-WR-TIMEZONE:America/New_York",
           "X-WR-CALDESC:Open hockey\\, stick & puck\\, father & son and adult clinics "
           "at Miami Ice Arena\\, Pines Ice Arena\\, Panthers IceDen and Baptist Health IcePlex.",
           "REFRESH-INTERVAL;VALUE=DURATION:PT6H", "X-PUBLISHED-TTL:PT6H"]
    ics = [fold(l) for l in header]
    if vtimezone:
        ics.append(vtimezone.replace("\n", "\r\n").replace("\r\r", "\r"))
    for b in blocks:
        ics += ["BEGIN:VEVENT", b, "END:VEVENT"]
    ics.append("END:VCALENDAR")

    with open(out_path, "w", encoding="utf-8", newline="") as fh:
        fh.write("\r\n".join(ics) + "\r\n")

    print(f"wrote {out_path}: {len(blocks)} events")
    print("\n".join(report))


if __name__ == "__main__":
    main()
