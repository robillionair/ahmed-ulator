// API tests against the real Pages Function handler with an in-memory
// SQLite stand-in for D1 (node:sqlite). Test PINs only — never real ones.
import { test } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { onRequest } from "../functions/api/[[path]].js";

function makeEnv() {
  const sqlite = new DatabaseSync(":memory:");
  for (const file of ["0001_init.sql", "0002_roles_delete_requests.sql"]) {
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
