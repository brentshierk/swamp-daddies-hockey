/* South Florida Rink Sheet -- team attendance on top of the aggregated feed.
 *
 * Schedule comes from sessions.json (same origin, rebuilt by the GitHub Action).
 * Attendance comes from the Cloudflare Worker below. Names and the team
 * passphrase live in each viewer's own browser, never in this file.
 */
(function () {
  "use strict";

  /* ======================= CONFIGURE THIS ======================= */
  // Your deployed Worker, no trailing slash. wrangler prints it on deploy.
  var WORKER = "https://rink-rsvp.YOUR-SUBDOMAIN.workers.dev";
  /* ============================================================== */

  var FEED = new URL("hockey.ics", location.href).href;
  var POLL_MS = 60000;

  var sched = null;          // {sessions, windowStart, windowEnd, generated}
  var rsvps = {};            // {sessionId: [{n, r}]}
  var notice = null;         // {kind, text}
  var gate = false;          // showing the passphrase prompt
  var offline = false;       // attendance backend unreachable
  var syncState = "";        // "" | "saving" | "error"
  var inFlight = 0;
  var toastTimer = null;

  /* ---------------- per-viewer storage ---------------- */
  function ls(k, v) {
    try {
      if (v === undefined) return localStorage.getItem(k);
      if (v === null) localStorage.removeItem(k);
      else localStorage.setItem(k, v);
      return v;
    } catch (e) { return null; }
  }
  function ss(k, v) {
    try {
      if (v === undefined) return sessionStorage.getItem(k);
      sessionStorage.setItem(k, v);
      return v;
    } catch (e) { return null; }
  }
  function myName() { return ls("rink.name") || ""; }
  function myRole() { return ls("rink.role") === "goalie" ? "goalie" : "skater"; }
  function myKey() { return ls("rink.key") || ""; }

  var filters = { type: [], rink: [], mine: false, team: false };
  try {
    var f = JSON.parse(ss("rink.filters") || "null");
    if (f && f.type && f.rink) filters = f;
  } catch (e) {}
  function saveFilters() { ss("rink.filters", JSON.stringify(filters)); }

  /* ---------------- helpers ---------------- */
  function esc(s) {
    return String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;")
      .replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  }
  // Names reach every teammate's screen: printable characters only. The Worker
  // applies the same rule -- this copy is for immediate feedback, not trust.
  function cleanName(raw) {
    var s = String(raw == null ? "" : raw), out = "", i, c;
    for (i = 0; i < s.length; i++) {
      c = s.charCodeAt(i);
      out += (c < 32 || c === 127 || s[i] === "<" || s[i] === ">") ? " " : s[i];
    }
    return out.replace(/\s+/g, " ").trim().slice(0, 24);
  }
  function att(id) { var l = rsvps[id]; return Array.isArray(l) ? l : []; }
  function tally(id) {
    var l = att(id), gk = 0, i;
    for (i = 0; i < l.length; i++) if (l[i].r === "goalie") gk++;
    return { n: l.length, gk: gk, sk: l.length - gk };
  }
  function iAmIn(id) {
    var n = myName(), l = att(id), i;
    if (!n) return false;
    for (i = 0; i < l.length; i++) if (l[i].n === n) return true;
    return false;
  }

  var DOW = ["SUNDAY", "MONDAY", "TUESDAY", "WEDNESDAY", "THURSDAY", "FRIDAY", "SATURDAY"];
  var MON = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  function bits(iso) {
    var a = String(iso).split("T"), d = a[0].split("-"), t = (a[1] || "0:0").split(":");
    return { h: +t[0], mi: +t[1] };
  }
  function clock(h, mi) {
    var ap = h >= 12 ? "pm" : "am", hh = h % 12;
    if (hh === 0) hh = 12;
    return hh + ":" + (mi < 10 ? "0" + mi : mi) + ap;
  }
  function startText(s) { var b = bits(s.iso); return clock(b.h, b.mi); }
  function endText(s) {
    var b = bits(s.iso), tot = b.h * 60 + b.mi + (s.mins || 60);
    return clock(Math.floor(tot / 60) % 24, tot % 60);
  }
  function dayKey(s) { return String(s.iso).slice(0, 10); }
  function dayLabel(key) {
    var d = key.split("-").map(Number), js = new Date(d[0], d[1] - 1, d[2]);
    return { dow: DOW[js.getDay()], date: MON[d[1] - 1] + " " + d[2] };
  }

  function sessions() { return (sched && sched.sessions) || []; }
  function visible(s) {
    if (filters.type.length && filters.type.indexOf(s.tkey) < 0) return false;
    if (filters.rink.length && filters.rink.indexOf(s.slug) < 0) return false;
    if (filters.mine && !iAmIn(s.id)) return false;
    if (filters.team && tally(s.id).n === 0) return false;
    return true;
  }

  /* ---------------- markup ---------------- */
  var TYPES = [["open", "Open / Pickup"], ["stick", "Stick &amp; Puck"],
               ["family", "Father &amp; Son"], ["clinic", "Clinic"],
               ["league", "League"], ["cancelled", "Cancelled"]];
  var RINKS = [["miami", "Miami Ice Arena"], ["pines", "Pines Ice Arena"],
               ["iceden", "Panthers IceDen"], ["iceplex", "Baptist Health IcePlex"]];

  function countBy(key, val) {
    var n = 0, ss2 = sessions(), i;
    for (i = 0; i < ss2.length; i++) if (ss2[i][key] === val) n++;
    return n;
  }
  function goingSessions() {
    var out = [], ss2 = sessions(), i;
    for (i = 0; i < ss2.length; i++) if (tally(ss2[i].id).n > 0) out.push(ss2[i]);
    return out;
  }

  function noticeHtml() {
    if (!notice) return "";
    return '<div class="banner ' + notice.kind + '"><span>' + esc(notice.text) + "</span></div>";
  }

  function whoHtml() {
    var n = myName(), r, mine = 0, ss2 = sessions(), i;
    if (!n) {
      return '<div class="card who"><h2>Who are you?</h2>' +
        '<p class="note">Kept in this browser only, so you name yourself once and it sticks.</p>' +
        '<form data-act="setname"><input name="nm" placeholder="First name + last initial" ' +
        'maxlength="24" autocomplete="name" aria-label="Your name">' +
        '<button class="btn" type="submit">Save</button></form></div>';
    }
    r = myRole();
    for (i = 0; i < ss2.length; i++) if (iAmIn(ss2[i].id)) mine++;
    return '<div class="card who"><h2>You</h2>' +
      '<div class="me"><b>' + esc(n) + '</b><span class="note">' + mine +
      " session" + (mine === 1 ? "" : "s") + " marked</span></div>" +
      '<div class="roles" role="group" aria-label="Your position">' +
      '<button type="button" data-act="role" data-v="skater" aria-pressed="' +
        (r === "skater") + '">Skater</button>' +
      '<button type="button" data-act="role" data-v="goalie" aria-pressed="' +
        (r === "goalie") + '">Goalie</button></div>' +
      '<button class="btn ghost" type="button" data-act="clearname">Not you? Change name</button></div>';
  }

  function gateHtml() {
    if (!gate) return "";
    return '<div class="card gate"><h2>Team passphrase</h2>' +
      '<p class="note">One word, shared with the team. Needed once per browser, ' +
      'then every tap saves. Ask whoever set this up.</p>' +
      '<form data-act="setkey"><input name="k" type="password" placeholder="Passphrase" ' +
      'maxlength="64" aria-label="Team passphrase">' +
      '<button class="btn" type="submit">Unlock</button></form></div>';
  }

  function subHtml() {
    return '<div class="card"><h2>Subscribe to the live feed</h2>' +
      '<div class="urlbar"><code id="feed">' + esc(FEED) + "</code>" +
      '<button class="btn" type="button" data-act="copy">Copy</button></div>' +
      '<p class="note">Add this once and every session below lands in your normal ' +
      "calendar app, refreshed on its own.</p><ul class=\"apps\">" +
      "<li><b>Google Calendar</b> Other calendars &rarr; + &rarr; From URL</li>" +
      "<li><b>Apple Calendar</b> File &rarr; New Calendar Subscription</li>" +
      "<li><b>Outlook</b> Add calendar &rarr; Subscribe from web</li>" +
      "<li><b>Phone</b> Syncs down automatically</li></ul></div>";
  }

  function rollHtml() {
    var r = goingSessions(), i, s, t, l, names, j, out, dl;
    if (!r.length) {
      return '<div class="card roll"><h2>Where the team is going</h2>' +
        '<p class="note">Nobody has marked a session yet. Tap <b>I&rsquo;m in</b> on any row ' +
        "below and it lands here for everyone.</p></div>";
    }
    out = '<div class="card roll"><h2>Where the team is going</h2><ol>';
    for (i = 0; i < r.length && i < 8; i++) {
      s = r[i]; t = tally(s.id); l = att(s.id); names = []; dl = dayLabel(dayKey(s));
      for (j = 0; j < l.length && j < 4; j++) names.push(l[j].n);
      if (l.length > 4) names.push("+" + (l.length - 4) + " more");
      out += '<li class="r-' + s.slug + '">' +
        '<span class="rday">' + dl.dow.slice(0, 3) + " " + dl.date + " &middot; " +
          startText(s) + "</span>" +
        '<span class="rtitle">' + esc(s.title) + "<small>" + esc(s.rink) + "</small></span>" +
        '<span class="rwho">' + esc(names.join(", ")) +
          (t.gk ? ' <span class="tag">' + t.gk + "G</span>" : "") + "</span></li>";
    }
    if (r.length > 8) {
      out += '<li><span class="rday"></span><span class="rwho">' + (r.length - 8) +
        " more session" + (r.length - 8 === 1 ? "" : "s") +
        " have people going &mdash; filter by <b>Anyone going</b> to see them all." +
        "</span><span></span></li>";
    }
    return out + "</ol></div>";
  }

  function filtersHtml() {
    var out = '<div class="filters" role="group" aria-label="Filter sessions">' +
      '<div class="frow"><span class="eyebrow">Type</span>', i, t;
    for (i = 0; i < TYPES.length; i++) {
      t = TYPES[i];
      out += '<button class="chip" type="button" data-act="f" data-k="type" data-v="' + t[0] +
        '" aria-pressed="' + (filters.type.indexOf(t[0]) >= 0) + '">' + t[1] +
        ' <span class="n">' + countBy("tkey", t[0]) + "</span></button>";
    }
    out += '</div><div class="frow"><span class="eyebrow">Rink</span>';
    for (i = 0; i < RINKS.length; i++) {
      t = RINKS[i];
      out += '<button class="chip r-' + t[0] + '" type="button" data-act="f" data-k="rink" data-v="' +
        t[0] + '" aria-pressed="' + (filters.rink.indexOf(t[0]) >= 0) + '">' +
        '<span class="dot"></span>' + esc(t[1]) + ' <span class="n">' +
        countBy("slug", t[0]) + "</span></button>";
    }
    return out + '</div><div class="frow"><span class="eyebrow">Show</span>' +
      '<button class="chip solo" type="button" data-act="f" data-k="team" aria-pressed="' +
        filters.team + '">Anyone going</button>' +
      '<button class="chip solo" type="button" data-act="f" data-k="mine" aria-pressed="' +
        filters.mine + '">I&rsquo;m in</button>' +
      '<button class="chip" type="button" data-act="clearf">Clear filters</button>' +
      '<span class="sync" data-state="' + syncState + '">' +
        (syncState === "saving" ? "saving&hellip;"
          : syncState === "error" ? "not saved"
          : offline ? "attendance offline" : "") +
      "</span></div></div>";
  }

  function rsvpHtml(s) {
    var t = tally(s.id), l = att(s.id), inIt = iAmIn(s.id), i, out, label;
    out = '<span class="rsvp">';
    if (t.n) {
      if (t.sk && t.gk) label = t.sk + " skater" + (t.sk === 1 ? "" : "s") + " &middot; " + t.gk + "G";
      else if (t.sk) label = t.sk + " skater" + (t.sk === 1 ? "" : "s");
      else label = t.gk + " goalie" + (t.gk === 1 ? "" : "s");
      out += "<details><summary>" + label + '</summary><div class="att"><ul>';
      for (i = 0; i < l.length; i++) {
        out += "<li><span>" + esc(l[i].n) + '</span><span class="role">' +
          (l[i].r === "goalie" ? "goalie" : "skater") + "</span></li>";
      }
      out += "</ul></div></details>";
    } else {
      out += '<span class="none">&mdash;</span>';
    }
    return out + '<button class="go' + (inIt ? " on" : "") + '" type="button" data-act="go" data-id="' +
      esc(s.id) + '" aria-pressed="' + inIt + '"' + (offline ? " disabled" : "") + ">" +
      (inIt ? "You&rsquo;re in" : "I&rsquo;m in") + "</button></span>";
  }

  function schedHtml() {
    var out = '<div class="sched">', shown = 0, cur = null, open = false;
    var ss2 = sessions(), i, j, s, k, dl, vis;
    for (i = 0; i < ss2.length; i++) {
      s = ss2[i];
      if (!visible(s)) continue;
      k = dayKey(s);
      if (k !== cur) {
        if (open) out += "</ul></section>";
        dl = dayLabel(k);
        vis = 0;
        for (j = 0; j < ss2.length; j++) {
          if (dayKey(ss2[j]) === k && visible(ss2[j])) vis++;
        }
        out += '<section class="day"><h3 class="day-head"><span class="dow">' + dl.dow +
          '</span><span class="date">' + dl.date + '</span><span class="count">' + vis +
          " session" + (vis === 1 ? "" : "s") + "</span></h3><ul class=\"slots\">";
        cur = k; open = true;
      }
      out += '<li class="slot' + (iAmIn(s.id) ? " mine" : "") + '"' +
        (s.tkey === "cancelled" ? ' data-cancelled="1"' : "") + ">" +
        '<span class="when"><b>' + startText(s) + "</b><i>" + endText(s) + "</i></span>" +
        '<span class="rinkname r-' + s.slug + '">' + esc(s.rink) + "</span>" +
        '<span class="what"><span class="title">' + esc(s.title) +
        '</span><span class="tag t-' + s.tkey + '">' + esc(s.tlabel) + "</span></span>" +
        rsvpHtml(s) + "</li>";
      shown++;
    }
    if (open) out += "</ul></section>";
    if (!shown) out += '<p class="empty">Nothing matches those filters. Clear one to widen the net.</p>';
    return out + "</div>";
  }

  function rinksHtml() {
    return '<section class="rinks">' +
      '<article class="rink-card c-miami"><h3>Miami Ice Arena</h3>' +
      '<p class="where">Miami &middot; 14770 SW 26th St</p><ul>' +
      "<li>Adult Open, Father &amp; Son and Adult Clinic run most nights after 9pm.</li>" +
      "<li>Weekday Father &amp; Son skates start at 6:00am.</li></ul></article>" +
      '<article class="rink-card c-pines"><h3>Pines Ice Arena</h3>' +
      '<p class="where">Pembroke Pines &middot; 12425 Taft St</p><ul>' +
      "<li>Adult Open (18+) $20. Father &amp; Son all ages, $20, or $25 adult + child.</li>" +
      "<li>Stick &amp; Puck here is 17-and-under only &mdash; no exceptions.</li>" +
      "<li>Includes the 40+ league schedule.</li></ul>" +
      '<p class="tel">954-704-8700 ext 0 to confirm</p></article>' +
      '<article class="rink-card c-iceden"><h3>Panthers IceDen</h3>' +
      '<p class="where">Coral Springs &middot; 3299 Sportsplex Dr</p><ul>' +
      "<li>Adult pickup is 18+ with valid ID; register up to 1 hour before.</li>" +
      "<li>Caps at 26 skaters + 4 goalies; cancels under 5 skaters.</li>" +
      "<li>Slowest of the four to post new ice.</li></ul>" +
      '<p class="tel">954-835-8500</p></article>' +
      '<article class="rink-card c-iceplex"><h3>Baptist Health IcePlex</h3>' +
      '<p class="where">Fort Lauderdale &middot; 501 NE 8th St</p><ul>' +
      "<li>Busiest Stick &amp; Puck schedule &mdash; often three slots a day.</li>" +
      "<li>Family Stick &amp; Puck is ages 6+; under 8 needs an adult on the ice.</li>" +
      "<li>Full gear and pre-registration required.</li></ul></article></section>";
  }

  function notesHtml() {
    return '<div class="card notes"><h2>How this page works</h2><dl>' +
      "<dt>The schedule rebuilds itself</dt><dd>A scheduled job reads all four rinks " +
      "every six hours and rewrites the feed and this page&rsquo;s session list. Nobody " +
      "maintains it by hand.</dd>" +
      "<dt>Attendance is shared instantly</dt><dd>Your tap posts straight to the team " +
      "database, and the page refreshes every minute and whenever you come back to the " +
      "tab, so you see teammates arrive without reloading.</dd>" +
      "<dt>Your name stays in your browser</dt><dd>Name, position and the team passphrase " +
      "are stored on your own device. The shared database holds only the names attached " +
      "to sessions.</dd>" +
      "<dt>RSVPs survive the window rolling</dt><dd>Sessions keep the same id across " +
      "rebuilds, so marking a skate three weeks out still shows when that week arrives.</dd>" +
      "<dt>Confirm before you drive</dt><dd>Every rink says its schedule can change " +
      "without notice, and registration still happens on the rink&rsquo;s own site.</dd>" +
      "</dl></div>";
  }

  function render() {
    var going = goingSessions().length, people = {}, id, l, j;
    for (id in rsvps) {
      if (Object.prototype.hasOwnProperty.call(rsvps, id)) {
        l = att(id);
        for (j = 0; j < l.length; j++) people[l[j].n] = 1;
      }
    }
    document.getElementById("root").innerHTML =
      '<div class="wrap"><header class="mast"><div class="rule"></div>' +
      '<span class="eyebrow">Four rinks &middot; one feed &middot; tap what you are skating</span>' +
      "<h1>South Florida Rink Sheet</h1>" +
      "<p>Open hockey, stick &amp; puck, father &amp; son and adult clinics at Miami Ice " +
      "Arena, Pines Ice Arena, Panthers IceDen and Baptist Health IcePlex &mdash; pulled " +
      "off each rink&rsquo;s own calendar, with the team&rsquo;s attendance on top.</p>" +
      '<div class="stats">' +
      '<span class="stat"><b>' + sessions().length + "</b><span>sessions ahead</span></span>" +
      '<span class="stat"><b>' + going + "</b><span>with someone going</span></span>" +
      '<span class="stat"><b>' + Object.keys(people).length + "</b><span>teammates in</span></span>" +
      '<span class="stat"><b>4</b><span>rinks</span></span></div></header>' +
      noticeHtml() +
      '<div class="panels">' + (gate ? gateHtml() : whoHtml()) + subHtml() + "</div>" +
      rollHtml() + rinksHtml() + filtersHtml() + schedHtml() + notesHtml() +
      '<p class="stamp">Window ' + esc(sched ? sched.windowStart : "") + " &ndash; " +
      esc(sched ? sched.windowEnd : "") + " &middot; built " +
      esc(sched ? sched.generated : "") + "</p></div>";
  }

  function toast(msg) {
    var el = document.querySelector(".toast");
    if (!el) {
      el = document.createElement("div");
      el.className = "toast";
      document.body.appendChild(el);
    }
    el.textContent = msg;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () {
      if (el.parentNode) el.parentNode.removeChild(el);
    }, 4000);
  }

  function setSync(state) {
    syncState = state;
    var el = document.querySelector(".sync");
    if (!el) return;
    el.setAttribute("data-state", state);
    el.innerHTML = state === "saving" ? "saving&hellip;"
      : state === "error" ? "not saved"
      : offline ? "attendance offline" : "";
  }

  /* ---------------- network ---------------- */
  function loadSchedule() {
    return fetch("sessions.json", { cache: "no-cache" }).then(function (r) {
      if (!r.ok) throw new Error("sessions.json " + r.status);
      return r.json();
    });
  }

  function loadRsvps() {
    return fetch(WORKER + "/rsvps", { cache: "no-store" }).then(function (r) {
      if (!r.ok) throw new Error("/rsvps " + r.status);
      return r.json();
    });
  }

  function postRsvp(id, name, role, on) {
    return fetch(WORKER + "/rsvp", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Rink-Key": myKey() },
      body: JSON.stringify({ id: id, name: name, role: role, on: on })
    }).then(function (r) {
      return r.json().then(function (body) { return { status: r.status, body: body }; },
                           function () { return { status: r.status, body: {} }; });
    });
  }

  function refresh() {
    if (offline || inFlight) return;
    loadRsvps().then(function (data) {
      rsvps = data || {};
      render();
    }, function () { /* a failed poll is not worth interrupting anyone over */ });
  }

  /* ---------------- actions ---------------- */
  function toggleGo(id) {
    var name = myName(), l, role, i, found = -1, wasIn, inp;
    if (!name) {
      notice = { kind: "warn", text: "Add your name first \u2014 the box is at the top of the page." };
      render();
      inp = document.querySelector(".who input");
      if (inp) { inp.focus(); inp.scrollIntoView({ block: "center" }); }
      return;
    }
    if (!myKey()) {
      gate = true;
      notice = { kind: "warn", text: "Enter the team passphrase once and this tap will save." };
      render();
      inp = document.querySelector(".gate input");
      if (inp) { inp.focus(); inp.scrollIntoView({ block: "center" }); }
      return;
    }

    l = att(id).slice();
    role = myRole();
    for (i = 0; i < l.length; i++) if (l[i].n === name) { found = i; break; }
    wasIn = found >= 0;
    if (wasIn) l.splice(found, 1);
    else l.push({ n: name, r: role });
    if (l.length) rsvps[id] = l; else delete rsvps[id];

    notice = null;
    render();
    var again = document.querySelector('.go[data-id="' + id + '"]');
    if (again) again.focus({ preventScroll: true });

    inFlight++;
    setSync("saving");
    postRsvp(id, name, role, !wasIn).then(function (res) {
      inFlight--;
      if (res.status === 200) { setSync(""); return; }
      // The write failed, so put the row back the way the server still has it.
      if (wasIn) {
        var back = att(id).slice();
        back.push({ n: name, r: role });
        rsvps[id] = back;
      } else {
        rsvps[id] = att(id).filter(function (x) { return x.n !== name; });
        if (!rsvps[id].length) delete rsvps[id];
      }
      if (res.status === 401) {
        ls("rink.key", null);
        gate = true;
        notice = { kind: "warn", text: "That passphrase was not accepted, so nothing was saved." };
      } else if (res.status === 409) {
        toast("That session is full.");
      } else {
        toast("Could not save that \u2014 tap again in a moment.");
      }
      setSync("error");
      render();
    }, function () {
      inFlight--;
      if (wasIn) {
        var back2 = att(id).slice();
        back2.push({ n: name, r: role });
        rsvps[id] = back2;
      } else {
        rsvps[id] = att(id).filter(function (x) { return x.n !== name; });
        if (!rsvps[id].length) delete rsvps[id];
      }
      setSync("error");
      toast("No connection \u2014 that tap was not saved.");
      render();
    });
  }

  document.addEventListener("click", function (ev) {
    var el = ev.target && ev.target.closest ? ev.target.closest("[data-act]") : null;
    if (!el) return;
    var act = el.getAttribute("data-act"), k, v, arr, ix;

    if (act === "go") {
      ev.preventDefault();
      toggleGo(el.getAttribute("data-id"));
    } else if (act === "f") {
      ev.preventDefault();
      k = el.getAttribute("data-k"); v = el.getAttribute("data-v");
      if (k === "mine" || k === "team") filters[k] = !filters[k];
      else {
        arr = filters[k]; ix = arr.indexOf(v);
        if (ix >= 0) arr.splice(ix, 1); else arr.push(v);
      }
      saveFilters(); render();
    } else if (act === "clearf") {
      ev.preventDefault();
      filters = { type: [], rink: [], mine: false, team: false };
      saveFilters(); render();
    } else if (act === "role") {
      ev.preventDefault();
      ls("rink.role", el.getAttribute("data-v"));
      render();
    } else if (act === "clearname") {
      ev.preventDefault();
      ls("rink.name", null);
      render();
    } else if (act === "copy") {
      ev.preventDefault();
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(FEED).then(
          function () { toast("Feed URL copied."); },
          function () { toast("Select the URL and copy it manually."); });
      } else {
        toast("Select the URL and copy it manually.");
      }
    }
  });

  document.addEventListener("submit", function (ev) {
    var t = ev.target, nm, key;
    if (t.matches('[data-act="setname"]')) {
      ev.preventDefault();
      nm = cleanName(t.elements.nm.value);
      if (!nm) { toast("Enter a name first."); return; }
      ls("rink.name", nm);
      notice = null;
      render();
    } else if (t.matches('[data-act="setkey"]')) {
      ev.preventDefault();
      key = String(t.elements.k.value || "").trim();
      if (!key) { toast("Enter the passphrase."); return; }
      ls("rink.key", key);
      gate = false;
      notice = null;
      render();
      toast("Unlocked. Tap a session to mark yourself in.");
    }
  });

  /* ---------------- boot ---------------- */
  if (WORKER.indexOf("YOUR-SUBDOMAIN") >= 0) {
    offline = true;
    notice = {
      kind: "warn",
      text: "Attendance is not wired up yet: set WORKER at the top of app.js to your " +
            "deployed Cloudflare Worker URL. The schedule and the feed still work."
    };
  }

  loadSchedule().then(function (data) {
    sched = data;
    render();
    if (offline) return null;
    return loadRsvps().then(function (r) {
      rsvps = r || {};
      render();
    }, function () {
      offline = true;
      notice = {
        kind: "warn",
        text: "Cannot reach the attendance service, so the schedule is read-only right now."
      };
      render();
    });
  }, function (err) {
    document.getElementById("root").innerHTML =
      '<div class="wrap"><div class="boot"><b>The schedule did not load.</b><span>' +
      esc(String(err)) + '</span><span>If this is a fresh deploy, check that the ' +
      '<b>build calendar</b> workflow has run and published sessions.json.</span></div></div>';
  });

  setInterval(refresh, POLL_MS);
  document.addEventListener("visibilitychange", function () {
    if (!document.hidden) refresh();
  });
  window.addEventListener("focus", refresh);
})();
