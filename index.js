/**
 * rink-rsvp -- attendance for the South Florida Rink Sheet.
 *
 *   GET  /rsvps  -> { "<sessionId>": [{ n, r }], ... }        open
 *   POST /rsvp   <- { id, name, role, on }                    needs X-Rink-Key
 *
 * The write is a desired-state set, not a toggle, so a retry after a dropped
 * response can never flip the answer back.
 *
 * The passphrase is a speed bump, not authentication: it lives in each
 * teammate's browser, never in the page source, and it stops a stranger who
 * finds this URL from editing the sheet. Anyone the team gives it to can write
 * as any name. That is the right trade for a hockey roster; it is not a
 * security boundary, so never put anything sensitive behind it.
 */

const NAME_MAX = 24;
const PER_SESSION_MAX = 40;
const ROLES = new Set(["skater", "goalie"]);

function cors(env, extra = {}) {
  return {
    "Access-Control-Allow-Origin": env.ALLOWED_ORIGIN || "*",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, X-Rink-Key",
    "Access-Control-Max-Age": "86400",
    Vary: "Origin",
    ...extra,
  };
}

function json(body, env, status = 200, extra = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: cors(env, {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      ...extra,
    }),
  });
}

/** Session ids are the first 12 hex chars of a sha1 -- reject anything else. */
function validId(v) {
  return typeof v === "string" && /^[0-9a-f]{12}$/.test(v);
}

/** Names land in every teammate's browser: printable characters only. */
function cleanName(raw) {
  if (typeof raw !== "string") return "";
  let out = "";
  for (const ch of raw) {
    const c = ch.codePointAt(0);
    out += c < 32 || c === 127 || ch === "<" || ch === ">" ? " " : ch;
  }
  return out.replace(/\s+/g, " ").trim().slice(0, NAME_MAX);
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: cors(env) });
    }

    if (request.method === "GET" && url.pathname === "/rsvps") {
      const { results } = await env.DB.prepare(
        "SELECT session_id, name, role FROM rsvp ORDER BY session_id, updated_at"
      ).all();
      const out = {};
      for (const row of results || []) {
        (out[row.session_id] ||= []).push({ n: row.name, r: row.role });
      }
      return json(out, env);
    }

    if (request.method === "POST" && url.pathname === "/rsvp") {
      if (!env.RINK_KEY || request.headers.get("X-Rink-Key") !== env.RINK_KEY) {
        return json({ error: "bad_key" }, env, 401);
      }

      let body;
      try {
        body = await request.json();
      } catch {
        return json({ error: "bad_json" }, env, 400);
      }

      const id = body?.id;
      const name = cleanName(body?.name);
      const role = ROLES.has(body?.role) ? body.role : "skater";
      const on = body?.on !== false;

      if (!validId(id)) return json({ error: "bad_id" }, env, 400);
      if (!name) return json({ error: "bad_name" }, env, 400);

      if (!on) {
        await env.DB.prepare("DELETE FROM rsvp WHERE session_id = ? AND name = ?")
          .bind(id, name)
          .run();
        return json({ ok: true, in: false }, env);
      }

      // ponytail: count-then-insert, so a burst of simultaneous writes could
      // land one or two over the cap. Move to a trigger if that ever matters.
      const row = await env.DB.prepare(
        "SELECT COUNT(*) AS n FROM rsvp WHERE session_id = ?"
      )
        .bind(id)
        .first();
      const already = await env.DB.prepare(
        "SELECT 1 FROM rsvp WHERE session_id = ? AND name = ?"
      )
        .bind(id, name)
        .first();
      if (!already && (row?.n ?? 0) >= PER_SESSION_MAX) {
        return json({ error: "session_full", max: PER_SESSION_MAX }, env, 409);
      }

      await env.DB.prepare(
        `INSERT INTO rsvp (session_id, name, role, updated_at)
         VALUES (?, ?, ?, datetime('now'))
         ON CONFLICT (session_id, name) DO UPDATE
           SET role = excluded.role, updated_at = excluded.updated_at`
      )
        .bind(id, name, role)
        .run();
      return json({ ok: true, in: true }, env);
    }

    return json({ error: "not_found" }, env, 404);
  },
};
