// The Ahmed-ulator API — Cloudflare Pages Function (catch-all under /api/).
// Storage: D1 binding `DB`. Optional shared station PIN via env APP_PIN.
//
// Routes:
//   GET    /api/auth            -> { pinRequired, authed, pinLength }
//   POST   /api/login           { pin } -> sets session cookie
//   GET    /api/state           -> settings, fuels, open shift + its sales,
//                                  today's sales, closed-shift history
//   POST   /api/sales           { fuelId, litres } or { fuelId, amountIqd },
//                                  payment: cash|card|credit
//   DELETE /api/sales/:id       -> delete a sale in the open shift (undo)
//   POST   /api/shift/close     { countedCash, denominations, expenses,
//                                  reason, meters }
//   GET    /api/export?from=YYYY-MM-DD&to=YYYY-MM-DD -> shifts + sales rows
//   PUT    /api/settings        { stationName, stationLocation, fuels: [...] }
//   POST   /api/reset           { demo: boolean } -> wipe sales/shifts,
//                                  optionally reload labelled demo data

const DEFAULT_FUELS = [
  { name: "Regular", price_per_litre: 600 },
  { name: "Normal", price_per_litre: 750 },
  { name: "Premium", price_per_litre: 900 },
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

// ---- PIN auth -------------------------------------------------------------
// Session cookie value is HMAC-SHA256(APP_PIN, fixed label), so no session
// table is needed and the PIN itself never leaves the server.
async function sessionToken(pin) {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(pin),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode("ahmed-ulator-session-v1"));
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function isAuthed(request, env) {
  if (!env.APP_PIN) return true;
  const cookie = request.headers.get("cookie") || "";
  const match = cookie.match(/(?:^|;\s*)ahmed_session=([a-f0-9]+)/);
  if (!match) return false;
  return match[1] === (await sessionToken(env.APP_PIN));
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
    [0, 50, "cash"], [1, 20, "cash"], [3, 80, "credit"], [1, 30, "card"],
    [0, 10, "cash"], [2, 25, "cash"], [3, 40, "cash"], [1, 15, "cash"],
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
  const path = url.pathname.replace(/^\/api\/?/, "");
  const method = request.method;

  if (!env.DB) {
    return json({ error: "D1 binding DB is not configured. See README setup steps." }, 500);
  }
  const db = env.DB;

  try {
    if (path === "auth" && method === "GET") {
      // pinLength lets the client auto-submit once the PIN is complete
      // (length only — the PIN itself never leaves the server).
      return json({
        pinRequired: Boolean(env.APP_PIN),
        authed: await isAuthed(request, env),
        pinLength: env.APP_PIN ? String(env.APP_PIN).length : 0,
      });
    }
    if (path === "login" && method === "POST") {
      if (!env.APP_PIN) return json({ ok: true });
      const body = await request.json().catch(() => ({}));
      if (String(body.pin || "") !== String(env.APP_PIN)) {
        return json({ error: "wrong_pin" }, 401);
      }
      const token = await sessionToken(env.APP_PIN);
      return json({ ok: true }, 200, {
        "set-cookie": `ahmed_session=${token}; HttpOnly; Path=/; SameSite=Lax; Max-Age=${60 * 60 * 24 * 30}`,
      });
    }

    if (!(await isAuthed(request, env))) {
      return json({ error: "unauthorized" }, 401);
    }

    await ensureSeeded(db);

    if (path === "state" && method === "GET") {
      const settings = await getSettings(db);
      const fuels = (await db.prepare("SELECT * FROM fuels WHERE active = 1 ORDER BY sort_order").all()).results;
      const shift = await openShift(db);
      const shiftSales = (
        await db.prepare("SELECT * FROM sales WHERE shift_id = ? ORDER BY id DESC").bind(shift.id).all()
      ).results;
      const today = nowIso().slice(0, 10);
      const todaySales = (
        await db.prepare("SELECT * FROM sales WHERE substr(created_at, 1, 10) = ? ORDER BY id DESC").bind(today).all()
      ).results;
      const history = (
        await db.prepare("SELECT * FROM shifts WHERE status = 'closed' ORDER BY id DESC LIMIT 60").all()
      ).results;
      // Attach per-shift totals for the owner history.
      for (const closed of history) {
        const totals = await db
          .prepare(
            "SELECT COUNT(*) AS n, COALESCE(SUM(amount_iqd),0) AS total, COALESCE(SUM(litres),0) AS litres FROM sales WHERE shift_id = ?"
          )
          .bind(closed.id)
          .first();
        closed.sales_count = totals.n;
        closed.sales_total = totals.total;
        closed.sales_litres = totals.litres;
      }
      return json({ settings, fuels, shift, shiftSales, todaySales, history });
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
      return json({ sale }, 201);
    }

    const deleteMatch = path.match(/^sales\/(\d+)$/);
    if (deleteMatch && method === "DELETE") {
      const shift = await openShift(db);
      const result = await db
        .prepare("DELETE FROM sales WHERE id = ? AND shift_id = ?")
        .bind(Number(deleteMatch[1]), shift.id)
        .run();
      if (!result.meta.changes) return json({ error: "not_found_or_closed" }, 404);
      return json({ ok: true });
    }

    if (path === "shift/close" && method === "POST") {
      const body = await request.json().catch(() => ({}));
      const shift = await openShift(db);
      const cashRow = await db
        .prepare("SELECT COALESCE(SUM(amount_iqd),0) AS total FROM sales WHERE shift_id = ? AND payment = 'cash'")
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
      const from = url.searchParams.get("from") || "0000-01-01";
      const to = url.searchParams.get("to") || "9999-12-31";
      const sales = (
        await db
          .prepare("SELECT * FROM sales WHERE substr(created_at, 1, 10) BETWEEN ? AND ? ORDER BY created_at, id")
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
             FROM sales WHERE shift_id = ?`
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
      const body = await request.json().catch(() => ({}));
      if (body.stationName !== undefined) await setSetting(db, "station_name", String(body.stationName).slice(0, 120));
      if (body.stationLocation !== undefined) {
        await setSetting(db, "station_location", String(body.stationLocation).slice(0, 120));
      }
      if (Array.isArray(body.fuels)) {
        for (const fuel of body.fuels) {
          await db
            .prepare("UPDATE fuels SET name = ?, price_per_litre = ? WHERE id = ?")
            .bind(String(fuel.name || "Fuel").slice(0, 60), Math.max(0, roundIqd(fuel.price_per_litre)), Number(fuel.id))
            .run();
        }
      }
      return json({ ok: true, settings: await getSettings(db) });
    }

    if (path === "reset" && method === "POST") {
      const body = await request.json().catch(() => ({}));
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
