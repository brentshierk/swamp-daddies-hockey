# South Florida Rink Sheet

Adult hockey at four South Florida rinks in one calendar feed, plus a page where
the team marks which sessions they're skating. Static site on GitHub Pages, one
Cloudflare Worker for attendance. No server to babysit.

| Rink | Source | How it's read |
|---|---|---|
| Miami Ice Arena | [adult hockey calendar](https://miamiicearena.com/adult-hockey-calendar) | public Google Calendar `.ics` |
| Pines Ice Arena | [adult](http://pinesice.com/hockey_adult_cal.asp) + [over-40](http://pinesice.com/hockey_over40_cal.asp) | public Google Calendar `.ics` |
| Panthers IceDen | [adult hockey](https://www.panthersiceden.com/hockey/adult-hockey) | DaySmart Recreation API (`company=panthers`) |
| Baptist Health IcePlex (FTL War Memorial) | [adult hockey](https://www.ftlwarmemorial.com/hockey/adult-hockey) | DaySmart Recreation API (`company=warmemorial`) |

Event titles are prefixed with the rink, so `[Pines Ice Arena] Adult Open` tells
you where to drive without opening the event.

## What's here

```
build_calendar.py       the four rinks -> hockey.ics      (stdlib only)
expand_sessions.py      hockey.ics -> sessions.json       (needs python-dateutil)
test_build_calendar.py  self-check for the filters and folding
index.html style.css app.js   the team page
worker/                 Cloudflare Worker + D1 schema for attendance
.github/workflows/      rebuilds and republishes every 6 hours
```

The Action publishes `index.html`, `style.css`, `app.js`, `hockey.ics` and
`sessions.json` to Pages. The page reads `sessions.json` for the schedule and
the Worker for attendance.

## Setup

### 1. Attendance backend (Cloudflare, free tier)

```bash
cd worker
npx wrangler login
npx wrangler d1 create rink-rsvp
```

Paste the printed `database_id` into `wrangler.toml`, then:

```bash
npx wrangler d1 execute rink-rsvp --remote --file=schema.sql
npx wrangler secret put RINK_KEY
npx wrangler deploy
```

`RINK_KEY` is the passphrase you give the team — one word is fine. `wrangler
deploy` prints the Worker URL.

### 2. Point the page at it

One edit:

- `app.js` — set `WORKER` to the URL wrangler printed (no trailing slash)

`worker/wrangler.toml` already has `ALLOWED_ORIGIN` set to
`https://brentshierk.github.io`, so there is nothing to change there.

### 3. Publish the site

1. **Settings → Pages → Source → GitHub Actions**
2. **Actions → build calendar → Run workflow**

The site lands at <https://brentshierk.github.io/swamp-daddies-hockey/>, and the
feed at `https://brentshierk.github.io/swamp-daddies-hockey/hockey.ics`.

Send the team the site URL and the passphrase. They enter a name and the
passphrase once per browser, then every tap saves.

## Subscribing to the feed

- **Google Calendar** — Other calendars → **+** → From URL → paste → Add
- **Apple Calendar** — File → New Calendar Subscription → paste
- **Outlook** — Add calendar → Subscribe from web → paste

Phone calendars pick it up once it's on your Google or Apple account.

## Build it locally

```bash
python3 build_calendar.py hockey.ics
python3 expand_sessions.py hockey.ics sessions.json 42
python3 test_build_calendar.py
python3 -m http.server 8000     # then open localhost:8000
```

## How attendance works

`GET /rsvps` is open — the schedule and who's going aren't secrets. `POST /rsvp`
needs the `X-Rink-Key` header. The write sends a desired state (`on: true|false`)
rather than a toggle, so retrying a dropped request can't flip the answer back.
The page updates optimistically and reverts the row if the write fails, and
refreshes every minute and whenever you return to the tab.

Session ids are `sha1(rink|start|title)`, stable across rebuilds. That's what
lets an RSVP three weeks out still be there when that week arrives, even though
the 42-day window rolls forward four times a day.

### What the passphrase is and isn't

It's a speed bump. It lives in each teammate's browser, never in the page
source, and it stops a stranger who finds the Worker URL from editing the sheet.
Anyone the team gives it to can write as any name. That's the right trade for a
hockey roster — it is not a security boundary, so don't put anything sensitive
behind it. To rotate it: `npx wrangler secret put RINK_KEY`, then everyone
re-enters it once.

## What gets filtered out

The Google-Calendar rinks publish adult-only calendars, so those pass through
untouched — including `CANCELLED` entries, which are worth seeing.

DaySmart carries every sheet of ice at those rinks, youth through pro, so
`build_calendar.py` keeps adult sessions (`ADULT`), then drops anything the youth
patterns claim (`YOUTH`) — that ordering is what stops `PDL Elite Skills Clinic -
10U/13U` from sneaking in on the word "clinic". `NOISE` drops private-lesson
blocks, freestyle, public skating and schedule notes from every source. Each rink
lists a separate `...Goalies` row beside every skater session;
`drop_goalie_twins` collapses those, since it's the same ice and the same
registration link.

If a rink renames its programs, the filters are three regexes at the top of
`build_calendar.py`, and `test_build_calendar.py` has a keep/drop list to extend.

## Known gaps

- **Panthers IceDen posts adult open hockey late.** Their drop-in calendar was
  empty for Aug–Sep 2026 while Mar–Jul each carried 25–53 sessions. Nothing to
  fix here; sessions appear in the feed once the rink schedules them.
- **RSVPs for sessions that fall out of the window stay in D1.** They're
  invisible and harmless. `DELETE FROM rsvp WHERE session_id NOT IN (...)` if the
  table ever bothers you.
- **The per-session cap counts before inserting**, so a burst of simultaneous
  writes could land one or two over 40. Doesn't matter for a hockey team.
- Registration still happens on the rink's own site; the feed and page link out.
