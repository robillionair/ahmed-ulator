// The Ahmed-ulator API — Cloudflare Pages Function (catch-all under /api/).
// Storage: D1 binding `DB`. Role PINs via env secrets OWNER_PIN (Ahmed) and
// CASHIER_PIN (workers). Legacy APP_PIN is accepted as the owner PIN until
// OWNER_PIN is set. PINs are never committed to this public repo.
//
// Routes:
//   GET    /api/auth            -> { pinRequired, authed, pinLength }
//   POST   /api/login           { pin } -> sets session cookie
//   GET    /api/state           -> settings, fuels, open shift + its sales,
//                                  today's sales, closed-shift history
//   POST   /api/sales           { fuelId, litres } or { fuelId, amountIqd },
//                                  payment: cash|card|credit
//                               With Authorization: Bearer <EVENTS_TOKEN>:
//                                  Muse recording — { fuel (name) or fuelId,
//                                  litres and/or amountIqd, payment,
//                                  created_at?, client_request_id? }
//   DELETE /api/sales/:id       -> owner: void sale now; cashier: request
//                                  owner approval (sale still counts)
//   POST   /api/sales/:id/approve-delete  owner only
//   POST   /api/sales/:id/reject-delete   owner only
//   POST   /api/logout          -> clear session cookie (switch user)
//   GET    /api/events?since_id=N&limit=50
//                               -> recent events for Muse polling
//                                  (sale_created, delete_requested,
//                                  delete_approved, delete_rejected,
//                                  deleted_by_owner). Auth: owner session OR
//                                  Authorization: Bearer <EVENTS_TOKEN>
//                                  secret. Fails closed if neither.
//   GET    /api/summary?date=YYYY-MM-DD   (or ?from=&to= for a range)
//                               -> litres + money per fuel, totals and
//                                  payment breakdown for that station day
//                                  (Asia/Baghdad). Same auth as /api/events.
//   POST   /api/shift/close     { countedCash, denominations, expenses,
//                                  reason, meters }
//   GET    /api/export?from=YYYY-MM-DD&to=YYYY-MM-DD -> shifts + sales rows
//   PUT    /api/settings        { stationName, stationLocation, fuels: [...] }
//   POST   /api/reset           { demo: boolean } -> wipe sales/shifts,
//                                  optionally reload labelled demo data
//   Keyless Muse API (owner-accepted risk, 2026-12-30): same handlers as
//   summary/sales-recording/events, no token — anyone with the URL can
//   read totals/events and record sales. Nothing else is keyless.
//   GET    /api/claude/summary  POST /api/claude/sales  GET /api/claude/events

const DEFAULT_FUELS = [
  { name: "Regular", price_per_litre: 600 },
  { name: "Normal", price_per_litre: 750 },
  { name: "Premium", price_per_litre: 900 },
  { name: "Super", price_per_litre: 1250 },
  { name: "Diesel", price_per_litre: 650 },
];

function json(data, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", ...extraHeaders },
  });
}

function nowIso() {
  return new Date().toISOString();
}

function roundIqd(v) {
  return Math.round(Number(v) || 0);
}
function roundLitres(v) {
  return Math.round((Number(v) || 0) * 100) / 100;
}

// Station day boundaries: Sulaymaniyah is Asia/Baghdad, UTC+3 year-round
// (Iraq does not observe DST). Sales are stored as UTC ISO timestamps, so
// a Baghdad calendar day D runs from (D-1)T21:00:00Z to DT21:00:00Z.
const STATION_TIMEZONE = "Asia/Baghdad";
const STATION_UTC_OFFSET_HOURS = 3;

function stationToday() {
  return new Date(Date.now() + STATION_UTC_OFFSET_HOURS * 3600_000).toISOString().slice(0, 10);
}

// "YYYY-MM-DD" -> UTC ISO instant of that Baghdad day's start, or null.
function baghdadDayStartUtc(dateStr) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateStr || "")) return null;
  const [y, m, d] = dateStr.split("-").map(Number);
  const ms = Date.UTC(y, m - 1, d) - STATION_UTC_OFFSET_HOURS * 3600_000;
  const check = new Date(ms + STATION_UTC_OFFSET_HOURS * 3600_000);
  if (check.getUTCFullYear() !== y || check.getUTCMonth() !== m - 1 || check.getUTCDate() !== d) return null;
  return new Date(ms).toISOString();
}

// ---- PIN auth -------------------------------------------------------------
// Two roles: owner (Ahmed, OWNER_PIN, legacy APP_PIN as fallback) and
// cashier (CASHIER_PIN). Session cookie value is HMAC-SHA256(pin, role
// label), so no session table is needed and PINs never leave the server.
// Role is derived server-side from the cookie on every request; the UI
// hiding owner screens is only a convenience, never the enforcement.
function ownerPin(env) { return env.OWNER_PIN || env.APP_PIN || ""; }
function cashierPin(env) { return env.CASHIER_PIN || ""; }
function pinRequired(env) { return Boolean(ownerPin(env) || cashierPin(env)); }

async function sessionToken(pin, role) {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(pin),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`ahmed-ulator-session-v2:${role}`));
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

// Returns "owner", "cashier", or null. With no PINs configured the app is
// open and treated as owner (local/demo use only).
async function sessionRole(request, env) {
  if (!pinRequired(env)) return "owner";
  const cookie = request.headers.get("cookie") || "";
  const match = cookie.match(/(?:^|;\s*)ahmed_session=([a-f0-9]+)/);
  if (!match) return null;
  if (ownerPin(env) && match[1] === (await sessionToken(ownerPin(env), "owner"))) return "owner";
  if (cashierPin(env) && match[1] === (await sessionToken(cashierPin(env), "cashier"))) return "cashier";
  return null;
}

async function audit(db, saleId, action, actorRole) {
  await db
    .prepare("INSERT INTO sale_audit (sale_id, action, actor_role, created_at) VALUES (?, ?, ?, ?)")
    .bind(saleId, action, actorRole, nowIso())
    .run();
}

// ---- Seeding --------------------------------------------------------------
async function ensureSeeded(db) {
  const fuelCount = await db.prepare("SELECT COUNT(*) AS n FROM fuels").first();
  if (fuelCount.n > 0) return;
  for (let i = 0; i < DEFAULT_FUELS.length; i++) {
    await db
      .prepare("INSERT INTO fuels (name, price_per_litre, sort_order) VALUES (?, ?, ?)")
      .bind(DEFAULT_FUELS[i].name, DEFAULT_FUELS[i].price_per_litre, i)
      .run();
  }
  await setSetting(db, "station_name", "");
  await setSetting(db, "station_location", "");
  await setSetting(db, "demo", "1");
  await seedDemoSales(db);
}

async function seedDemoSales(db) {
  const shift = await openShift(db);
  const fuels = (await db.prepare("SELECT * FROM fuels WHERE active = 1 ORDER BY sort_order").all()).results;
  // Clearly-labelled demo sales so the till can be tried immediately.
  // Wipe them with Settings -> Start fresh.
  const demo = [
    [0, 50, "cash"], [1, 20, "cash"], [4, 80, "credit"], [1, 30, "card"],
    [0, 10, "cash"], [3, 25, "cash"], [4, 40, "cash"], [1, 15, "cash"],
  ];
  for (const [fuelIndex, litres, payment] of demo) {
    const fuel = fuels[fuelIndex] || fuels[0];
    await db
      .prepare(
        "INSERT INTO sales (shift_id, fuel_id, fuel_name, price_per_litre, litres, amount_iqd, payment, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)"
      )
      .bind(shift.id, fuel.id, fuel.name, fuel.price_per_litre, litres, roundIqd(litres * fuel.price_per_litre), payment, nowIso())
      .run();
  }
}

async function getSettings(db) {
  const rows = (await db.prepare("SELECT key, value FROM settings").all()).results;
  const map = {};
  for (const row of rows) map[row.key] = row.value;
  return {
    stationName: map.station_name || "",
    stationLocation: map.station_location || "",
    demo: map.demo === "1",
  };
}

async function setSetting(db, key, value) {
  await db
    .prepare("INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
    .bind(key, String(value))
    .run();
}

async function openShift(db) {
  let shift = await db.prepare("SELECT * FROM shifts WHERE status = 'open' ORDER BY id DESC LIMIT 1").first();
  if (!shift) {
    const result = await db.prepare("INSERT INTO shifts (status, opened_at) VALUES ('open', ?)").bind(nowIso()).run();
    shift = await db.prepare("SELECT * FROM shifts WHERE id = ?").bind(result.meta.last_row_id).first();
  }
  return shift;
}

// ---- Handler --------------------------------------------------------------
export async function onRequest(context) {
  const { request, env } = context;
  const url = new URL(request.url);
  let path = url.pathname.replace(/^\/api\/?/, "");
  const method = request.method;
  // Keyless Muse routes reuse the summary / sale-recording / events
  // handlers below; every other route stays behind PIN/token auth.
  const keylessClaude = path.startsWith("claude/");
  if (keylessClaude) path = path.slice("claude/".length);
  const keylessAllowed =
    (path === "summary" && method === "GET") ||
    (path === "sales" && method === "POST") ||
    (path === "events" && method === "GET");

  if (!env.DB) {
    return json({ error: "D1 binding DB is not configured. See README setup steps." }, 500);
  }
  const db = env.DB;

  try {
    if (keylessClaude && !keylessAllowed) return json({ error: "not_found" }, 404);
    if (path === "auth" && method === "GET") {
      if (path === "events" && method === "GET") {
      const bearer = (request.headers.get("authorization") || "").replace(/^Bearer\s+/i, "");
      const tokenOk = Boolean(env.EVENTS_TOKEN) && bearer === String(env.EVENTS_TOKEN);
      const session = await sessionRole(request, env);
      if (!keylessClaude && !tokenOk && session !== "owner") {
        return json({ error: env.EVENTS_TOKEN ? "unauthorized" : "events_not_configured" }, env.EVENTS_TOKEN ? 401 : 503);
      }
      const sinceId = Math.max(0, Number(url.searchParams.get("since_id")) || 0);
      const limit = Math.min(200, Math.max(1, Number(url.searchParams.get("limit")) || 50));
      const events = (
        await db
          .prepare(
            `SELECT a.id AS event_id, a.action AS type, a.actor_role, a.created_at,
                    a.sale_id, s.fuel_name, s.litres, s.amount_iqd, s.payment,
                    s.shift_id, s.delete_requested_at, s.voided_at
             FROM sale_audit a LEFT JOIN sales s ON s.id = a.sale_id
             WHERE a.id > ? ORDER BY a.id ASC LIMIT ?`
          )
          .bind(sinceId, limit)
          .all()
      ).results;
      const latest = events.length ? events[events.length - 1].event_id : sinceId;
      return json({ events, latest_event_id: latest });
    }

    const role = await sessionRole(request, env);
      return json({
        pinRequired: pinRequired(env),
        authed: Boolean(role),
        role,
        pinLength: pinRequired(env) ? 4 : 0,
      });
    }
    if (path === "login" && method === "POST") {
      if (!pinRequired(env)) return json({ ok: true, role: "owner" });
      const body = await request.json().catch(() => ({}));
      const pin = String(body.pin || "");
      let role = null;
      if (ownerPin(env) && pin === String(ownerPin(env))) role = "owner";
      else if (cashierPin(env) && pin === String(cashierPin(env))) role = "cashier";
      if (!role) return json({ error: "wrong_pin" }, 401);
      const token = await sessionToken(pin, role);
      return json({ ok: true, role }, 200, {
        "set-cookie": `ahmed_session=${token}; HttpOnly; Path=/; SameSite=Lax; Max-Age=${60 * 60 * 24 * 30}`,
      });
    }
    if (path === "logout" && method === "POST") {
      return json({ ok: true }, 200, {
        "set-cookie": "ahmed_session=; HttpOnly; Path=/; SameSite=Lax; Max-Age=0",
      });
    }

    if (path === "events" && method === "GET") {
      const bearer = (request.headers.get("authorization") || "").replace(/^Bearer\s+/i, "");
      const tokenOk = Boolean(env.EVENTS_TOKEN) && bearer === String(env.EVENTS_TOKEN);
      const session = await sessionRole(request, env);
      if (!keylessClaude && !tokenOk && session !== "owner") {
        return json({ error: env.EVENTS_TOKEN ? "unauthorized" : "events_not_configured" }, env.EVENTS_TOKEN ? 401 : 503);
      }
      const sinceId = Math.max(0, Number(url.searchParams.get("since_id")) || 0);
      const limit = Math.min(200, Math.max(1, Number(url.searchParams.get("limit")) || 50));
      const events = (
        await db
          .prepare(
            `SELECT a.id AS event_id, a.action AS type, a.actor_role, a.created_at,
                    a.sale_id, s.fuel_name, s.litres, s.amount_iqd, s.payment,
                    s.shift_id, s.delete_requested_at, s.voided_at
             FROM sale_audit a LEFT JOIN sales s ON s.id = a.sale_id
             WHERE a.id > ? ORDER BY a.id ASC LIMIT ?`
          )
          .bind(sinceId, limit)
          .all()
      ).results;
      const latest = events.length ? events[events.length - 1].event_id : sinceId;
      return json({ events, latest_event_id: latest });
    }

    if (path === "summary" && method === "GET") {
      const bearer = (request.headers.get("authorization") || "").replace(/^Bearer\s+/i, "");
      const tokenOk = Boolean(env.EVENTS_TOKEN) && bearer === String(env.EVENTS_TOKEN);
      const session = await sessionRole(request, env);
      if (!keylessClaude && !tokenOk && session !== "owner") {
        return json({ error: env.EVENTS_TOKEN ? "unauthorized" : "events_not_configured" }, env.EVENTS_TOKEN ? 401 : 503);
      }
      const fromParam = url.searchParams.get("from");
      const toParam = url.searchParams.get("to");
      const dateParam = url.searchParams.get("date");
      let fromDate, toDate;
      if (fromParam || toParam) {
        fromDate = fromParam || toParam;
        toDate = toParam || fromParam;
      } else {
        fromDate = toDate = dateParam || stationToday();
      }
      const startUtc = baghdadDayStartUtc(fromDate);
      const endDayStartUtc = baghdadDayStartUtc(toDate);
      if (!startUtc || !endDayStartUtc || fromDate > toDate) {
        return json({ error: "invalid_date", detail: "Use date=YYYY-MM-DD or from=YYYY-MM-DD&to=YYYY-MM-DD" }, 400);
      }
      const endUtc = new Date(Date.parse(endDayStartUtc) + 24 * 3600_000).toISOString();
      // Voided sales are excluded; delete-requested-but-not-approved sales
      // still count, matching the till totals rule.
      const where = "created_at >= ? AND created_at < ? AND voided_at IS NULL";
      const fuels = (
        await db
          .prepare(
            `SELECT fuel_name, COUNT(*) AS sales, COALESCE(SUM(litres),0) AS litres,
                    COALESCE(SUM(amount_iqd),0) AS amount_iqd
             FROM sales WHERE ${where} GROUP BY fuel_name ORDER BY amount_iqd DESC, fuel_name`
          )
          .bind(startUtc, endUtc)
          .all()
      ).results.map((r) => ({
        fuel_name: r.fuel_name,
        litres: roundLitres(r.litres),
        amount_iqd: roundIqd(r.amount_iqd),
        sales: r.sales,
      }));
      const payments = (
        await db
          .prepare(
            `SELECT payment, COUNT(*) AS sales, COALESCE(SUM(amount_iqd),0) AS amount_iqd
             FROM sales WHERE ${where} GROUP BY payment ORDER BY payment`
          )
          .bind(startUtc, endUtc)
          .all()
      ).results.map((r) => ({ payment: r.payment, amount_iqd: roundIqd(r.amount_iqd), sales: r.sales }));
      const pending = await db
        .prepare(
          `SELECT COUNT(*) AS sales, COALESCE(SUM(amount_iqd),0) AS amount_iqd
           FROM sales WHERE ${where} AND delete_requested_at IS NOT NULL`
        )
        .bind(startUtc, endUtc)
        .first();
      const totals = {
        litres: roundLitres(fuels.reduce((s, f) => s + f.litres, 0)),
        amount_iqd: fuels.reduce((s, f) => s + f.amount_iqd, 0),
        sales: fuels.reduce((s, f) => s + f.sales, 0),
      };
      return json({
        ...(fromDate === toDate ? { date: fromDate } : { from: fromDate, to: toDate }),
        timezone: STATION_TIMEZONE,
        fuels,
        totals,
        payments,
        pending_delete_requests: { sales: pending.sales, amount_iqd: roundIqd(pending.amount_iqd) },
      });
    }

    // Muse sale recording: Ahmed tells his Muse "50 litres Super cash"
    // and it records the sale with the EVENTS_TOKEN bearer. Owner session
    // also works; cashier sessions must use the till flow below, which
    // this branch rejects so a cashier cookie can never act as Muse.
    if (path === "sales" && method === "POST" && (keylessClaude || request.headers.get("authorization"))) {
      const bearer = (request.headers.get("authorization") || "").replace(/^Bearer\s+/i, "");
      const tokenOk = Boolean(env.EVENTS_TOKEN) && bearer === String(env.EVENTS_TOKEN);
      const session = await sessionRole(request, env);
      if (!keylessClaude && !tokenOk && session !== "owner") {
        return json({ error: env.EVENTS_TOKEN ? "unauthorized" : "events_not_configured" }, env.EVENTS_TOKEN ? 401 : 503);
      }
      await ensureSeeded(db);
      let body;
      if (keylessClaude) {
        const text = await request.text();
        if (text.length > 4096) return json({ error: "body_too_large" }, 413);
        try { body = JSON.parse(text || "{}"); } catch { body = {}; }
      } else {
        body = await request.json().catch(() => ({}));
      }
      const clientRequestId = body.client_request_id ? String(body.client_request_id).slice(0, 128) : null;
      if (clientRequestId) {
        const existing = await db
          .prepare("SELECT * FROM sales WHERE client_request_id = ?")
          .bind(clientRequestId)
          .first();
        if (existing) return json({ sale: existing, deduped: true }, 200);
      }
      let fuel = null;
      if (body.fuelId !== undefined && body.fuelId !== null) {
        fuel = await db.prepare("SELECT * FROM fuels WHERE id = ? AND active = 1").bind(Number(body.fuelId)).first();
      } else if (body.fuel) {
        fuel = await db
          .prepare("SELECT * FROM fuels WHERE active = 1 AND lower(name) = lower(?)")
          .bind(String(body.fuel).trim())
          .first();
      }
      if (!fuel) return json({ error: "unknown_fuel" }, 400);
      const payment = ["cash", "card", "credit"].includes(body.payment) ? body.payment : "cash";
      let litres;
      let amount;
      if (body.amountIqd !== undefined && body.amountIqd !== null && body.amountIqd !== "") {
        amount = roundIqd(body.amountIqd);
        litres = fuel.price_per_litre > 0 ? roundLitres(amount / fuel.price_per_litre) : 0;
        if (body.litres !== undefined && body.litres !== null && body.litres !== "") {
          litres = roundLitres(body.litres);
        }
      } else {
        litres = roundLitres(body.litres);
        amount = roundIqd(litres * fuel.price_per_litre);
      }
      if (litres <= 0 || amount <= 0) return json({ error: "invalid_sale" }, 400);
      if (keylessClaude && (litres > 100000 || amount > 100000000)) {
        return json({ error: "invalid_sale", detail: "litres <= 100000, amountIqd <= 100000000" }, 400);
      }
      let createdAt = nowIso();
      if (body.created_at) {
        const parsed = Date.parse(body.created_at);
        if (Number.isNaN(parsed)) return json({ error: "invalid_timestamp" }, 400);
        if (keylessClaude && (parsed < Date.now() - 90 * 24 * 3600_000 || parsed > Date.now() + 24 * 3600_000)) {
          return json({ error: "invalid_timestamp", detail: "created_at must be within the last 90 days and not more than 1 day ahead" }, 400);
        }
        createdAt = new Date(parsed).toISOString();
      }
      const shift = await openShift(db);
      let result;
      try {
        result = await db
          .prepare(
            "INSERT INTO sales (shift_id, fuel_id, fuel_name, price_per_litre, litres, amount_iqd, payment, created_at, client_request_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)"
          )
          .bind(shift.id, fuel.id, fuel.name, fuel.price_per_litre, litres, amount, payment, createdAt, clientRequestId)
          .run();
      } catch (err) {
        // Unique client_request_id raced a retry: return the first sale.
        if (clientRequestId && String(err && err.message).includes("UNIQUE")) {
          const existing = await db
            .prepare("SELECT * FROM sales WHERE client_request_id = ?")
            .bind(clientRequestId)
            .first();
          if (existing) return json({ sale: existing, deduped: true }, 200);
        }
        throw err;
      }
      const sale = await db.prepare("SELECT * FROM sales WHERE id = ?").bind(result.meta.last_row_id).first();
      await audit(db, sale.id, "sale_created", "muse");
      return json({ sale }, 201);
    }

    const role = await sessionRole(request, env);
    if (!role) {
      return json({ error: "unauthorized" }, 401);
    }
    const ownerOnly = () =>
      role === "owner" ? null : json({ error: "owner_only" }, 403);

    await ensureSeeded(db);

    if (path === "state" && method === "GET") {
      const settings = await getSettings(db);
      const fuels = (await db.prepare("SELECT * FROM fuels WHERE active = 1 ORDER BY sort_order").all()).results;
      const shift = await openShift(db);
      const shiftSales = (
        await db.prepare("SELECT * FROM sales WHERE shift_id = ? AND voided_at IS NULL ORDER BY id DESC").bind(shift.id).all()
      ).results;
      const today = nowIso().slice(0, 10);
      const todaySales = (
        await db.prepare("SELECT * FROM sales WHERE substr(created_at, 1, 10) = ? AND voided_at IS NULL ORDER BY id DESC").bind(today).all()
      ).results;
      const history = (
        await db.prepare("SELECT * FROM shifts WHERE status = 'closed' ORDER BY id DESC LIMIT 60").all()
      ).results;
      // Attach per-shift totals for the owner history.
      for (const closed of history) {
        const totals = await db
          .prepare(
            "SELECT COUNT(*) AS n, COALESCE(SUM(amount_iqd),0) AS total, COALESCE(SUM(litres),0) AS litres FROM sales WHERE shift_id = ? AND voided_at IS NULL"
          )
          .bind(closed.id)
          .first();
        closed.sales_count = totals.n;
        closed.sales_total = totals.total;
        closed.sales_litres = totals.litres;
      }
      const pendingDeleteRequests =
        role === "owner"
          ? (await db
              .prepare(
                "SELECT * FROM sales WHERE delete_requested_at IS NOT NULL AND voided_at IS NULL ORDER BY delete_requested_at, id"
              )
              .all()).results
          : [];
      return json({ settings, fuels, shift, shiftSales, todaySales, history, role, pendingDeleteRequests });
    }

    if (path === "sales" && method === "POST") {
      const body = await request.json().catch(() => ({}));
      const fuel = await db.prepare("SELECT * FROM fuels WHERE id = ? AND active = 1").bind(Number(body.fuelId)).first();
      if (!fuel) return json({ error: "unknown_fuel" }, 400);
      const payment = ["cash", "card", "credit"].includes(body.payment) ? body.payment : "cash";
      let litres;
      let amount;
      if (body.amountIqd !== undefined && body.amountIqd !== null && body.amountIqd !== "") {
        amount = roundIqd(body.amountIqd);
        litres = fuel.price_per_litre > 0 ? roundLitres(amount / fuel.price_per_litre) : 0;
      } else {
        litres = roundLitres(body.litres);
        amount = roundIqd(litres * fuel.price_per_litre);
      }
      if (litres <= 0 || amount <= 0) return json({ error: "invalid_sale" }, 400);
      const shift = await openShift(db);
      const result = await db
        .prepare(
          "INSERT INTO sales (shift_id, fuel_id, fuel_name, price_per_litre, litres, amount_iqd, payment, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)"
        )
        .bind(shift.id, fuel.id, fuel.name, fuel.price_per_litre, litres, amount, payment, nowIso())
        .run();
      const sale = await db.prepare("SELECT * FROM sales WHERE id = ?").bind(result.meta.last_row_id).first();
      await audit(db, sale.id, "sale_created", role);
      return json({ sale }, 201);
    }

    const deleteMatch = path.match(/^sales\/(\d+)$/);
    if (deleteMatch && method === "DELETE") {
      const saleId = Number(deleteMatch[1]);
      const shift = await openShift(db);
      const sale = await db
        .prepare("SELECT * FROM sales WHERE id = ? AND shift_id = ? AND voided_at IS NULL")
        .bind(saleId, shift.id)
        .first();
      if (!sale) return json({ error: "not_found_or_closed" }, 404);
      if (role === "owner") {
        await db
          .prepare("UPDATE sales SET voided_at = ?, voided_by = 'owner', delete_requested_at = NULL, delete_requested_by = NULL WHERE id = ?")
          .bind(nowIso(), saleId)
          .run();
        await audit(db, saleId, sale.delete_requested_at ? "delete_approved" : "deleted_by_owner", "owner");
        return json({ ok: true, voided: true });
      }
      // Cashier: never deletes directly. The sale stays in every total
      // until Ahmed approves the request.
      if (!sale.delete_requested_at) {
        await db
          .prepare("UPDATE sales SET delete_requested_at = ?, delete_requested_by = 'cashier' WHERE id = ?")
          .bind(nowIso(), saleId)
          .run();
        await audit(db, saleId, "delete_requested", "cashier");
      }
      return json({ ok: true, pendingApproval: true }, 202);
    }

    const decideMatch = path.match(/^sales\/(\d+)\/(approve-delete|reject-delete)$/);
    if (decideMatch && method === "POST") {
      const denied = ownerOnly();
      if (denied) return denied;
      const saleId = Number(decideMatch[1]);
      const sale = await db
        .prepare("SELECT * FROM sales WHERE id = ? AND voided_at IS NULL AND delete_requested_at IS NOT NULL")
        .bind(saleId)
        .first();
      if (!sale) return json({ error: "no_pending_request" }, 404);
      if (decideMatch[2] === "approve-delete") {
        await db
          .prepare("UPDATE sales SET voided_at = ?, voided_by = 'owner', delete_requested_at = NULL, delete_requested_by = NULL WHERE id = ?")
          .bind(nowIso(), saleId)
          .run();
        await audit(db, saleId, "delete_approved", "owner");
        return json({ ok: true, voided: true });
      }
      await db
        .prepare("UPDATE sales SET delete_requested_at = NULL, delete_requested_by = NULL WHERE id = ?")
        .bind(saleId)
        .run();
      await audit(db, saleId, "delete_rejected", "owner");
      return json({ ok: true, rejected: true });
    }

    if (path === "shift/close" && method === "POST") {
      const body = await request.json().catch(() => ({}));
      const shift = await openShift(db);
      const cashRow = await db
        .prepare("SELECT COALESCE(SUM(amount_iqd),0) AS total FROM sales WHERE shift_id = ? AND payment = 'cash' AND voided_at IS NULL")
        .bind(shift.id)
        .first();
      const expenses = roundIqd(body.expenses);
      const counted = roundIqd(body.countedCash);
      const expected = roundIqd(cashRow.total - expenses);
      await db
        .prepare(
          `UPDATE shifts SET status = 'closed', closed_at = ?, counted_cash = ?, denominations = ?,
             expenses = ?, expected_cash = ?, difference = ?, reason = ?, meters = ?
           WHERE id = ?`
        )
        .bind(
          nowIso(),
          counted,
          JSON.stringify(body.denominations || {}),
          expenses,
          expected,
          counted - expected,
          body.reason || null,
          JSON.stringify(body.meters || []),
          shift.id
        )
        .run();
      const next = await openShift(db);
      return json({ ok: true, closedShiftId: shift.id, expectedCash: expected, difference: counted - expected, newShift: next });
    }

    if (path === "export" && method === "GET") {
      const denied = ownerOnly();
      if (denied) return denied;
      const from = url.searchParams.get("from") || "0000-01-01";
      const to = url.searchParams.get("to") || "9999-12-31";
      const sales = (
        await db
          .prepare("SELECT * FROM sales WHERE substr(created_at, 1, 10) BETWEEN ? AND ? AND voided_at IS NULL ORDER BY created_at, id")
          .bind(from, to)
          .all()
      ).results;
      const shifts = (
        await db
          .prepare("SELECT * FROM shifts WHERE substr(opened_at, 1, 10) BETWEEN ? AND ? ORDER BY opened_at, id")
          .bind(from, to)
          .all()
      ).results;
      for (const shift of shifts) {
        const totals = await db
          .prepare(
            `SELECT COUNT(*) AS n, COALESCE(SUM(amount_iqd),0) AS total, COALESCE(SUM(litres),0) AS litres,
                    COALESCE(SUM(CASE WHEN payment='cash' THEN amount_iqd ELSE 0 END),0) AS cash_total,
                    COALESCE(SUM(CASE WHEN payment='card' THEN amount_iqd ELSE 0 END),0) AS card_total,
                    COALESCE(SUM(CASE WHEN payment='credit' THEN amount_iqd ELSE 0 END),0) AS credit_total
             FROM sales WHERE shift_id = ? AND voided_at IS NULL`
          )
          .bind(shift.id)
          .first();
        Object.assign(shift, {
          sales_count: totals.n,
          sales_total: totals.total,
          sales_litres: totals.litres,
          cash_total: totals.cash_total,
          card_total: totals.card_total,
          credit_total: totals.credit_total,
        });
      }
      return json({ from, to, shifts, sales });
    }

    if (path === "settings" && method === "PUT") {
      const denied = ownerOnly();
      if (denied) return denied;
      const body = await request.json().catch(() => ({}));
      if (body.stationName !== undefined) await setSetting(db, "station_name", String(body.stationName).slice(0, 120));
      if (body.stationLocation !== undefined) {
        await setSetting(db, "station_location", String(body.stationLocation).slice(0, 120));
      }
      if (Array.isArray(body.fuels)) {
        // Owner-editable fuel list: entries with an id update (or deactivate
        // with active:false — historical sales keep their name/price
        // snapshot), entries without an id are new fuels Ahmed added.
        const activeCount = body.fuels.filter((f) => f.active !== false).length;
        if (activeCount < 1) return json({ error: "need_one_fuel" }, 400);
        // The submitted list is the full fuel list: existing active fuels
        // missing from it (or marked active:false) are deactivated.
        const keptIds = new Set(body.fuels.filter((f) => f.id && f.active !== false).map((f) => Number(f.id)));
        const existing = (await db.prepare("SELECT id FROM fuels WHERE active = 1").all()).results;
        for (const row of existing) {
          if (!keptIds.has(row.id)) {
            await db.prepare("UPDATE fuels SET active = 0 WHERE id = ?").bind(row.id).run();
          }
        }
        let nextSort = (await db.prepare("SELECT COALESCE(MAX(sort_order), -1) AS m FROM fuels").first()).m + 1;
        for (const fuel of body.fuels) {
          const name = String(fuel.name || "").trim().slice(0, 60);
          const price = Math.max(0, roundIqd(fuel.price_per_litre));
          if (fuel.id) {
            if (fuel.active === false) {
              await db.prepare("UPDATE fuels SET active = 0 WHERE id = ?").bind(Number(fuel.id)).run();
            } else if (name) {
              await db
                .prepare("UPDATE fuels SET name = ?, price_per_litre = ?, active = 1 WHERE id = ?")
                .bind(name, price, Number(fuel.id))
                .run();
            }
          } else if (name && fuel.active !== false) {
            await db
              .prepare("INSERT INTO fuels (name, price_per_litre, sort_order, active) VALUES (?, ?, ?, 1)")
              .bind(name, price, nextSort++)
              .run();
          }
        }
      }
      return json({ ok: true, settings: await getSettings(db) });
    }

    if (path === "reset" && method === "POST") {
      const denied = ownerOnly();
      if (denied) return denied;
      const body = await request.json().catch(() => ({}));
      await db.prepare("DELETE FROM sale_audit").run();
      await db.prepare("DELETE FROM sales").run();
      await db.prepare("DELETE FROM shifts").run();
      await setSetting(db, "demo", body.demo ? "1" : "0");
      if (body.demo) await seedDemoSales(db);
      else await openShift(db);
      return json({ ok: true });
    }

    return json({ error: "not_found" }, 404);
  } catch (err) {
    return json({ error: "server_error", detail: String(err && err.message ? err.message : err) }, 500);
  }
}
