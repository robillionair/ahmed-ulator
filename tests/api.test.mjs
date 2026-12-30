// API tests against the real Pages Function handler with an in-memory
// SQLite stand-in for D1 (node:sqlite). Test PINs only — never real ones.
import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { onRequest } from "../functions/api/[[path]].js";

function makeEnv() {
  const sqlite = new DatabaseSync(":memory:");
  for (const file of ["0001_init.sql", "0002_roles_delete_requests.sql", "0003_muse_sale_recording.sql"]) {
    sqlite.exec(readFileSync(new URL(`../migrations/${file}`, import.meta.url), "utf8"));
  }
  const db = {
    prepare(sql) {
      let params = [];
      const stmt = sqlite.prepare(sql);
      return {
        bind(...p) { params = p; return this; },
        async first() { return stmt.get(...params) ?? null; },
        async all() { return { results: stmt.all(...params) }; },
        async run() {
          const r = stmt.run(...params);
          return { meta: { last_row_id: Number(r.lastInsertRowid), changes: Number(r.changes) } };
        },
      };
    },
  };
  return { env: { DB: db, OWNER_PIN: "0001", CASHIER_PIN: "0002" }, sqlite };
}

async function call(env, method, path, { body, cookie } = {}) {
  const req = new Request(`http://test/api/${path}`, {
    method,
    headers: { "content-type": "application/json", ...(cookie ? { cookie } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const res = await onRequest({ request: req, env });
  const data = await res.json().catch(() => ({}));
  return { status: res.status, data, cookie: res.headers.get("set-cookie")?.split(";")[0] };
}

async function login(env, pin) {
  const r = await call(env, "POST", "login", { body: { pin } });
  assert.equal(r.status, 200);
  return r;
}

test("roles: owner and cashier PINs log in with distinct roles, wrong PIN rejected", async () => {
  const { env } = makeEnv();
  assert.equal((await login(env, "0001")).data.role, "owner");
  assert.equal((await login(env, "0002")).data.role, "cashier");
  assert.equal((await call(env, "POST", "login", { body: { pin: "9999" } })).status, 401);
  assert.equal((await call(env, "GET", "state")).status, 401);
});

test("seeded fuels include Super", async () => {
  const { env } = makeEnv();
  const owner = await login(env, "0001");
  const state = await call(env, "GET", "state", { cookie: owner.cookie });
  assert.ok(state.data.fuels.some((f) => f.name === "Super"));
});

test("cashier undo is a request: sale still counts until owner approves", async () => {
  const { env, sqlite } = makeEnv();
  const owner = await login(env, "0001");
  const cashier = await login(env, "0002");
  await call(env, "POST", "reset", { body: { demo: false }, cookie: owner.cookie });
  const state = await call(env, "GET", "state", { cookie: cashier.cookie });
  const fuel = state.data.fuels[0];
  const sale = (await call(env, "POST", "sales", {
    body: { fuelId: fuel.id, litres: 10, payment: "cash" }, cookie: cashier.cookie,
  })).data.sale;

  const req = await call(env, "DELETE", `sales/${sale.id}`, { cookie: cashier.cookie });
  assert.equal(req.status, 202);
  assert.equal(req.data.pendingApproval, true);

  // Still counted everywhere while pending.
  const pending = await call(env, "GET", "state", { cookie: owner.cookie });
  assert.equal(pending.data.shiftSales.length, 1);
  assert.equal(pending.data.pendingDeleteRequests.length, 1);
  assert.ok(pending.data.shiftSales[0].delete_requested_at);

  // Cashier cannot approve their own request.
  assert.equal((await call(env, "POST", `sales/${sale.id}/approve-delete`, { body: {}, cookie: cashier.cookie })).status, 403);

  const approved = await call(env, "POST", `sales/${sale.id}/approve-delete`, { body: {}, cookie: owner.cookie });
  assert.equal(approved.status, 200);
  const after = await call(env, "GET", "state", { cookie: owner.cookie });
  assert.equal(after.data.shiftSales.length, 0);
  assert.equal(after.data.pendingDeleteRequests.length, 0);

  const audit = sqlite.prepare("SELECT action, actor_role FROM sale_audit ORDER BY id").all();
  assert.deepEqual(audit.map((a) => [a.action, a.actor_role]), [
    ["sale_created", "cashier"],
    ["delete_requested", "cashier"],
    ["delete_approved", "owner"],
  ]);
});

test("owner rejection clears the request and the sale stays counted", async () => {
  const { env } = makeEnv();
  const owner = await login(env, "0001");
  const cashier = await login(env, "0002");
  await call(env, "POST", "reset", { body: { demo: false }, cookie: owner.cookie });
  const fuel = (await call(env, "GET", "state", { cookie: cashier.cookie })).data.fuels[0];
  const sale = (await call(env, "POST", "sales", {
    body: { fuelId: fuel.id, litres: 5, payment: "cash" }, cookie: cashier.cookie,
  })).data.sale;
  await call(env, "DELETE", `sales/${sale.id}`, { cookie: cashier.cookie });
  assert.equal((await call(env, "POST", `sales/${sale.id}/reject-delete`, { body: {}, cookie: owner.cookie })).status, 200);
  const state = await call(env, "GET", "state", { cookie: owner.cookie });
  assert.equal(state.data.shiftSales.length, 1);
  assert.equal(state.data.shiftSales[0].delete_requested_at, null);
  assert.equal(state.data.pendingDeleteRequests.length, 0);
});

test("owner deletes directly; cashier is blocked from owner-only actions", async () => {
  const { env } = makeEnv();
  const owner = await login(env, "0001");
  const cashier = await login(env, "0002");
  await call(env, "POST", "reset", { body: { demo: false }, cookie: owner.cookie });
  const fuel = (await call(env, "GET", "state", { cookie: owner.cookie })).data.fuels[0];
  const sale = (await call(env, "POST", "sales", {
    body: { fuelId: fuel.id, litres: 5, payment: "cash" }, cookie: cashier.cookie,
  })).data.sale;
  const del = await call(env, "DELETE", `sales/${sale.id}`, { cookie: owner.cookie });
  assert.equal(del.status, 200);
  assert.equal(del.data.voided, true);

  assert.equal((await call(env, "PUT", "settings", { body: { stationName: "X" }, cookie: cashier.cookie })).status, 403);
  assert.equal((await call(env, "POST", "reset", { body: { demo: false }, cookie: cashier.cookie })).status, 403);
  assert.equal((await call(env, "GET", "export", { cookie: cashier.cookie })).status, 403);
});

test("start fresh wipes sales/shifts, keeps fuels and station settings", async () => {
  const { env } = makeEnv();
  const owner = await login(env, "0001");
  await call(env, "GET", "state", { cookie: owner.cookie }); // seeds demo
  await call(env, "PUT", "settings", { body: { stationName: "Ternimal" }, cookie: owner.cookie });
  assert.equal((await call(env, "POST", "reset", { body: { demo: false }, cookie: owner.cookie })).status, 200);
  const state = await call(env, "GET", "state", { cookie: owner.cookie });
  assert.equal(state.data.shiftSales.length, 0);
  assert.equal(state.data.history.length, 0);
  assert.equal(state.data.settings.demo, false);
  assert.equal(state.data.settings.stationName, "Ternimal");
  assert.ok(state.data.fuels.some((f) => f.name === "Super"));
});

test("owner can add and remove fuels; history keeps its snapshot", async () => {
  const { env } = makeEnv();
  const owner = await login(env, "0001");
  await call(env, "POST", "reset", { body: { demo: false }, cookie: owner.cookie });
  const before = (await call(env, "GET", "state", { cookie: owner.cookie })).data.fuels;
  const added = await call(env, "PUT", "settings", {
    body: { fuels: [...before, { name: "Kerosene", price_per_litre: 500 }] },
    cookie: owner.cookie,
  });
  assert.equal(added.status, 200);
  let fuels = (await call(env, "GET", "state", { cookie: owner.cookie })).data.fuels;
  const kerosene = fuels.find((f) => f.name === "Kerosene");
  assert.ok(kerosene);

  const sale = (await call(env, "POST", "sales", {
    body: { fuelId: kerosene.id, litres: 10, payment: "cash" }, cookie: owner.cookie,
  })).data.sale;
  assert.equal(sale.fuel_name, "Kerosene");

  await call(env, "PUT", "settings", {
    body: { fuels: fuels.filter((f) => f.id !== kerosene.id) },
    cookie: owner.cookie,
  });
  const state = await call(env, "GET", "state", { cookie: owner.cookie });
  assert.ok(!state.data.fuels.some((f) => f.name === "Kerosene"));
  assert.equal(state.data.shiftSales[0].fuel_name, "Kerosene"); // snapshot intact
  assert.equal(state.data.shiftSales[0].amount_iqd, 5000);
});

test("events endpoint: token or owner only, since_id polling", async () => {
  const { env } = makeEnv();
  env.EVENTS_TOKEN = "test-events-token";
  const owner = await login(env, "0001");
  const cashier = await login(env, "0002");
  await call(env, "POST", "reset", { body: { demo: false }, cookie: owner.cookie });
  const fuel = (await call(env, "GET", "state", { cookie: cashier.cookie })).data.fuels[0];
  const sale = (await call(env, "POST", "sales", {
    body: { fuelId: fuel.id, litres: 10, payment: "cash" }, cookie: cashier.cookie,
  })).data.sale;
  await call(env, "DELETE", `sales/${sale.id}`, { cookie: cashier.cookie });

  // No auth and cashier session are both rejected.
  assert.equal((await call(env, "GET", "events")).status, 401);
  assert.equal((await call(env, "GET", "events", { cookie: cashier.cookie })).status, 401);

  const req = new Request("http://test/api/events?since_id=0", {
    headers: { authorization: "Bearer test-events-token" },
  });
  const res = await onRequest({ request: req, env });
  assert.equal(res.status, 200);
  const data = await res.json();
  assert.deepEqual(data.events.map((e) => e.type), ["sale_created", "delete_requested"]);
  assert.equal(data.events[1].sale_id, sale.id);
  assert.equal(data.latest_event_id, data.events[1].event_id);

  const req2 = new Request(`http://test/api/events?since_id=${data.latest_event_id}`, {
    headers: { authorization: "Bearer test-events-token" },
  });
  const data2 = await (await onRequest({ request: req2, env })).json();
  assert.equal(data2.events.length, 0);

  // Owner session also works; unset token fails closed for token callers.
  assert.equal((await call(env, "GET", "events", { cookie: owner.cookie })).status, 200);
  delete env.EVENTS_TOKEN;
  const req3 = new Request("http://test/api/events", { headers: { authorization: "Bearer test-events-token" } });
  assert.equal((await onRequest({ request: req3, env })).status, 503);
});

test("summary endpoint: per-fuel litres/money for a Baghdad day, token or owner only", async () => {
  const { env, sqlite } = makeEnv();
  env.EVENTS_TOKEN = "test-events-token";
  const owner = await login(env, "0001");
  const cashier = await login(env, "0002");
  await call(env, "POST", "reset", { body: { demo: false }, cookie: owner.cookie });
  let fuels = (await call(env, "GET", "state", { cookie: owner.cookie })).data.fuels;
  await call(env, "PUT", "settings", {
    body: { fuels: [...fuels, { name: "Diesel", price_per_litre: 650 }] },
    cookie: owner.cookie,
  });
  fuels = (await call(env, "GET", "state", { cookie: owner.cookie })).data.fuels;
  const regular = fuels.find((f) => f.name === "Super");
  const diesel = fuels.find((f) => f.name === "Diesel");

  // Insert sales directly with controlled UTC timestamps.
  // Baghdad day 2026-12-30 = 2026-12-29T21:00Z .. 2026-12-30T21:00Z.
  const shiftId = sqlite.prepare("SELECT id FROM shifts WHERE status='open'").get().id;
  const insert = sqlite.prepare(
    `INSERT INTO sales (shift_id, fuel_id, fuel_name, price_per_litre, litres, amount_iqd, payment, created_at, delete_requested_at, voided_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  );
  // In-day: 2026-12-30 01:00 Baghdad = 2026-12-29T22:00Z (previous UTC date!)
  insert.run(shiftId, regular.id, "Super", 600, 10, 6000, "cash", "2026-12-29T22:00:00.000Z", null, null);
  insert.run(shiftId, regular.id, "Super", 600, 5, 3000, "card", "2026-12-30T10:00:00.000Z", "2026-12-30T10:05:00.000Z", null); // pending delete: still counts
  insert.run(shiftId, diesel.id, "Diesel", 650, 20, 13000, "cash", "2026-12-30T20:59:59.000Z", null, null);
  insert.run(shiftId, diesel.id, "Diesel", 650, 99, 64350, "cash", "2026-12-30T12:00:00.000Z", null, "2026-12-30T12:30:00.000Z"); // voided: excluded
  insert.run(shiftId, regular.id, "Super", 600, 7, 4200, "cash", "2026-12-30T21:00:00.000Z", null, null); // next Baghdad day

  assert.equal((await call(env, "GET", "summary?date=2026-12-30")).status, 401);
  assert.equal((await call(env, "GET", "summary?date=2026-12-30", { cookie: cashier.cookie })).status, 401);
  assert.equal((await call(env, "GET", "summary?date=30-12-2026", { cookie: owner.cookie })).status, 400);

  const req = new Request("http://test/api/summary?date=2026-12-30", {
    headers: { authorization: "Bearer test-events-token" },
  });
  const res = await onRequest({ request: req, env });
  assert.equal(res.status, 200);
  const data = await res.json();
  assert.equal(data.date, "2026-12-30");
  assert.equal(data.timezone, "Asia/Baghdad");
  assert.deepEqual(data.fuels, [
    { fuel_name: "Diesel", litres: 20, amount_iqd: 13000, sales: 1 },
    { fuel_name: "Super", litres: 15, amount_iqd: 9000, sales: 2 },
  ]);
  assert.deepEqual(data.totals, { litres: 35, amount_iqd: 22000, sales: 3 });
  assert.deepEqual(data.payments, [
    { payment: "card", amount_iqd: 3000, sales: 1 },
    { payment: "cash", amount_iqd: 19000, sales: 2 },
  ]);
  assert.deepEqual(data.pending_delete_requests, { sales: 1, amount_iqd: 3000 });

  // Range covers both Baghdad days; owner session works too.
  const range = await call(env, "GET", "summary?from=2026-12-30&to=2026-12-31", { cookie: owner.cookie });
  assert.equal(range.status, 200);
  assert.equal(range.data.from, "2026-12-30");
  assert.equal(range.data.totals.amount_iqd, 26200);
  assert.equal(range.data.totals.sales, 4);

  // Unset token fails closed for token callers.
  delete env.EVENTS_TOKEN;
  const req2 = new Request("http://test/api/summary", { headers: { authorization: "Bearer test-events-token" } });
  assert.equal((await onRequest({ request: req2, env })).status, 503);
});

test("muse sale recording: token records by fuel name, dedupes, cashier rejected", async () => {
  const { env, sqlite } = makeEnv();
  env.EVENTS_TOKEN = "test-events-token";
  const owner = await login(env, "0001");
  const cashier = await login(env, "0002");
  await call(env, "POST", "reset", { body: { demo: false }, cookie: owner.cookie });

  async function museSale(body, headers = { authorization: "Bearer test-events-token" }) {
    const req = new Request("http://test/api/sales", {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify(body),
    });
    const res = await onRequest({ request: req, env });
    return { status: res.status, data: await res.json().catch(() => ({})) };
  }

  // "50 litres Super cash" — Super is seeded at 1250 IQD/L.
  const first = await museSale({ fuel: "super", litres: 50, payment: "cash", client_request_id: "muse-req-1" });
  assert.equal(first.status, 201);
  assert.equal(first.data.sale.fuel_name, "Super");
  assert.equal(first.data.sale.amount_iqd, 62500);

  // Retry with same client_request_id dedupes, no second sale/event.
  const retry = await museSale({ fuel: "Super", litres: 50, payment: "cash", client_request_id: "muse-req-1" });
  assert.equal(retry.status, 200);
  assert.equal(retry.data.deduped, true);
  assert.equal(retry.data.sale.id, first.data.sale.id);

  // Amount-only computes litres; explicit timestamp honoured.
  const byAmount = await museSale({ fuel: "Super", amountIqd: 12500, payment: "card", created_at: "2026-12-30T08:00:00.000Z" });
  assert.equal(byAmount.status, 201);
  assert.equal(byAmount.data.sale.litres, 10);
  assert.equal(byAmount.data.sale.created_at, "2026-12-30T08:00:00.000Z");

  // Validation and auth.
  assert.equal((await museSale({ fuel: "Nope", litres: 5 })).status, 400);
  assert.equal((await museSale({ fuel: "Super", litres: 0 })).status, 400);
  assert.equal((await museSale({ fuel: "Super", litres: 5 }, { authorization: "Bearer wrong" })).status, 401);
  assert.equal((await museSale({ fuel: "Super", litres: 5 }, { authorization: "Bearer wrong", cookie: cashier.cookie })).status, 401);

  // Audit: sale_created by muse, exactly once per recorded sale.
  const audit = sqlite.prepare("SELECT action, actor_role FROM sale_audit ORDER BY id").all();
  assert.deepEqual(audit.map((a) => [a.action, a.actor_role]), [
    ["sale_created", "muse"],
    ["sale_created", "muse"],
  ]);
  // And it shows in the summary for its Baghdad day.
  const req = new Request("http://test/api/summary?date=2026-12-30", {
    headers: { authorization: "Bearer test-events-token" },
  });
  const summary = await (await onRequest({ request: req, env })).json();
  assert.ok(summary.totals.sales >= 1);
});

test("keyless Muse API: summary/sales/events open, everything else closed, abuse guards", async () => {
  const { env, sqlite } = makeEnv();
  env.EVENTS_TOKEN = "test-events-token";
  const owner = await login(env, "0001");
  await call(env, "POST", "reset", { body: { demo: false }, cookie: owner.cookie });

  // Keyless sale recording by fuel name, deduped on retry.
  const sale = await call(env, "POST", "claude/sales", {
    body: { fuel: "Super", amountIqd: 10000, payment: "cash", client_request_id: "keyless-1" },
  });
  assert.equal(sale.status, 201);
  assert.equal(sale.data.sale.fuel_name, "Super");
  const retry = await call(env, "POST", "claude/sales", {
    body: { fuel: "Super", amountIqd: 10000, payment: "cash", client_request_id: "keyless-1" },
  });
  assert.equal(retry.status, 200);
  assert.equal(retry.data.deduped, true);
  assert.equal(retry.data.sale.id, sale.data.sale.id);
  const audit = sqlite.prepare("SELECT action, actor_role FROM sale_audit ORDER BY id").all();
  assert.deepEqual(audit.map((a) => [a.action, a.actor_role]), [["sale_created", "muse"]]);

  // Keyless summary + events.
  const summary = await call(env, "GET", "claude/summary");
  assert.equal(summary.status, 200);
  assert.equal(summary.data.totals.amount_iqd, 10000);
  assert.equal(summary.data.totals.sales, 1);
  const events = await call(env, "GET", "claude/events?since_id=0");
  assert.equal(events.status, 200);
  assert.deepEqual(events.data.events.map((e) => e.type), ["sale_created"]);

  // Nothing else is keyless.
  assert.equal((await call(env, "PUT", "claude/settings", { body: { stationName: "X" } })).status, 404);
  assert.equal((await call(env, "POST", "claude/reset", { body: { demo: false } })).status, 404);
  assert.equal((await call(env, "GET", "claude/export")).status, 404);
  assert.equal((await call(env, "POST", `claude/sales/${sale.data.sale.id}/approve-delete`, { body: {} })).status, 404);
  assert.equal((await call(env, "POST", "claude/login", { body: { pin: "0001" } })).status, 404);
  assert.equal((await call(env, "POST", "claude/shift/close", { body: {} })).status, 404);
  // And the plain routes still require auth.
  assert.equal((await call(env, "PUT", "settings", { body: { stationName: "X" } })).status, 401);
  assert.equal((await call(env, "POST", "reset", { body: { demo: false } })).status, 401);

  // Abuse guards.
  assert.equal((await call(env, "POST", "claude/sales", { body: { fuel: "Super", litres: 100001 } })).status, 400);
  assert.equal((await call(env, "POST", "claude/sales", { body: { fuel: "Super", amountIqd: 100000001 } })).status, 400);
  assert.equal((await call(env, "POST", "claude/sales", { body: { fuel: "Nope", litres: 5 } })).status, 400);
  assert.equal((await call(env, "POST", "claude/sales", { body: { fuel: "Super", litres: -5 } })).status, 400);
  const old = new Date(Date.now() - 91 * 24 * 3600_000).toISOString();
  assert.equal((await call(env, "POST", "claude/sales", { body: { fuel: "Super", litres: 5, created_at: old } })).status, 400);
  const future = new Date(Date.now() + 2 * 24 * 3600_000).toISOString();
  assert.equal((await call(env, "POST", "claude/sales", { body: { fuel: "Super", litres: 5, created_at: future } })).status, 400);
  const big = await call(env, "POST", "claude/sales", {
    body: { fuel: "Super", litres: 5, client_request_id: "x".repeat(5000) },
  });
  assert.equal(big.status, 413);
});
