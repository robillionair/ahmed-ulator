# The Ahmed-ulator

**Ahmed you glad it's not Excel?**
Fuel, cash and shifts — counted in minutes.

A deliberately simple cashier till for a petrol station: record each fuel sale
in a few taps during the day, then count the cash at the end of the shift and
see immediately whether the drawer balances — instead of counting everything by
hand in the evening and typing it into a spreadsheet.

Works in any modern browser on phone, tablet or laptop. The owner can open the
same address from anywhere to check today's numbers and past shifts.

## Features (v1, kept minimal on purpose)

- **New sale till** — tap a fuel (Regular / Normal / Premium / Diesel), enter
  litres with 10/20/30/50 presets or the keypad, or switch to **Amount** and
  enter dinars (litres are calculated). Cash / Card / Credit, one big
  **Add sale** button, undo for mistakes, totals update immediately.
- **End shift** — review the shift, count cash by dinar denomination
  (50,000 / 25,000 / 10,000 / 5,000 / 1,000 / 500 / 250), enter expenses paid
  from the drawer, optional pump-meter check, green/red balance with a reason
  picker, close the shift.
- **Owner view** — today's totals and closed-shift history.
- **Excel export** — real `.xlsx` download (Shifts + individual Sales sheets)
  for Today / This week / This month / a custom date range.
- **Languages** — English (default), Kurdish, Arabic, with proper RTL layout.
  The choice is remembered per device. Numerals stay Western (0–9).
- **Settings** (owner only) — station name/location, fuel names and IQD price
  per litre, add/remove fuel options (default set includes Super), start
  fresh (wipe demo data; tap twice to confirm), reload demo data.
- **Two PIN roles** — owner PIN (`OWNER_PIN`, Ahmed) and cashier PIN
  (`CASHIER_PIN`, workers). Cashiers sell and close shifts, but cannot
  change settings/fuels, export, or start fresh, and their Undo becomes a
  request Ahmed approves or rejects in the Owner view. A sale with a pending
  request still counts in totals until Ahmed approves; approved deletes void
  the sale (audit trail kept), they are not hard-deleted.

The app ships with clearly labelled **demo data** ("Demo Station") so it can be
tried immediately. Use **Settings → Start fresh** before real use.

## Architecture

No build step and no dependencies — Cloudflare Pages serves the files as-is:

```
public/                 static frontend (HTML/CSS/JS, relative paths)
  index.html
  styles.css
  js/app.js             UI
  js/logic.js           money/fuel math (shared with tests)
  js/xlsx.js            dependency-free .xlsx writer
  js/i18n.js            English / Kurdish / Arabic strings
functions/api/[[path]].js   Pages Function: the whole JSON API under /api/
migrations/0001_init.sql    D1 schema
tests/                  Node tests for the math and the .xlsx writer
wrangler.toml           Pages + D1 binding config
```

Data lives in a **Cloudflare D1** database (binding name `DB`): `settings`,
`fuels`, `shifts`, `sales`. Sales store a snapshot of the fuel name and price,
so renaming a fuel or changing its price never rewrites history.

## Cloudflare setup (owner steps)

You need: a Cloudflare account with the `robillionair.com` zone, and this repo
on GitHub. In order:

### 1. Create the D1 database

```bash
npx wrangler login
npx wrangler d1 create ahmed-ulator
```

Copy the `database_id` it prints into `wrangler.toml`, replacing
`REPLACE_WITH_YOUR_D1_DATABASE_ID`, and commit that change. (The ID is not a
secret; it is fine in this public repo.)

### 2. Create the tables

```bash
npx wrangler d1 migrations apply ahmed-ulator --remote
```

(No terminal handy? In the Cloudflare dashboard open **Storage & Databases →
D1 → ahmed-ulator → Console** and paste the contents of
`migrations/0001_init.sql`.)

### 3. Create the Pages project from this repo

Cloudflare dashboard → **Workers & Pages → Create → Pages → Connect to Git** →
select `robillionair/ahmed-ulator`, then:

- Production branch: `main`
- Framework preset: **None**
- Build command: *(leave empty)*
- Build output directory: `public`
- Root directory: *(leave empty / `/`)*

Deploy. You get a `https://ahmed-ulator.pages.dev` address (name may vary).

### 4. Bind the database and set the PIN

In the Pages project → **Settings → Bindings → Add → D1 database**:

- Variable name: `DB`
- D1 database: `ahmed-ulator`

Then **Settings → Variables and Secrets → Add → Secret**:

- Name: `OWNER_PIN`, value: Ahmed's owner PIN.
- Name: `CASHIER_PIN`, value: the workers' cashier PIN.
  (Legacy `APP_PIN` is still accepted as the owner PIN if `OWNER_PIN` is unset.)

> If no PINs are set, **anyone who knows the URL can see and change the
> station's numbers.** Set them before real use. Never commit PINs to this
> repo.

Redeploy after adding the binding/secret (**Deployments → ⋯ → Retry
deployment**, or push any commit).

### 5. Put it on robillionair.com — pick one route

The frontend uses only relative asset and API paths, so it works both at a
domain root and under a subpath. Two options:

#### Option A (recommended, simplest): `ahmed-ulator.robillionair.com`

A Pages custom domain must be a whole hostname — Pages cannot serve a project
under a path of an existing site — so a subdomain is the zero-maintenance
route:

1. Pages project → **Custom domains → Set up a custom domain**.
2. Enter `ahmed-ulator.robillionair.com`.
3. If the `robillionair.com` zone is in the same Cloudflare account, the DNS
   record is created for you; confirm and wait for the certificate (usually
   minutes).

Done. Staff bookmark `https://ahmed-ulator.robillionair.com`.

#### Option B: `robillionair.com/ahmed-ulator` (subpath)

This needs a small **Worker route** in front that forwards `/ahmed-ulator/*`
to the Pages project with the prefix stripped:

1. Finish steps 1–4 above so the app works on its `*.pages.dev` address.
2. Dashboard → **Workers & Pages → Create → Worker**, name it e.g.
   `ahmed-ulator-proxy`, and deploy this code (replace the pages.dev host
   with your real one):

   ```js
   const ORIGIN = "https://ahmed-ulator.pages.dev";

   export default {
     async fetch(request) {
       const url = new URL(request.url);
       if (url.pathname === "/ahmed-ulator") {
         return Response.redirect(url.origin + "/ahmed-ulator/", 308);
       }
       const path = url.pathname.replace(/^\/ahmed-ulator/, "") || "/";
       const target = ORIGIN + path + url.search;
       const init = {
         method: request.method,
         headers: request.headers,
         body: ["GET", "HEAD"].includes(request.method) ? undefined : request.body,
         redirect: "manual",
       };
       return fetch(target, init);
     },
   };
   ```

3. In that Worker → **Settings → Domains & Routes → Add route**:
   `robillionair.com/ahmed-ulator*` on the `robillionair.com` zone.
4. Open `https://robillionair.com/ahmed-ulator/` — the trailing slash matters
   for relative paths; the redirect above handles the no-slash case.

Notes for Option B: the PIN session cookie is set for path `/`, so it works
under the subpath; the proxy is one more moving part to own, which is why
Option A is recommended unless the subpath URL itself matters.

### 6. First real use

Open the app, enter the PIN, then **Settings**: set the real station name and
location, correct the fuel names and prices, and tap **Start fresh** to wipe
the demo sales.

## Local development

```bash
npm test                                   # math + .xlsx tests (Node 20+)
npx wrangler d1 migrations apply ahmed-ulator --local
npx wrangler pages dev public              # http://localhost:8788
```

For a local PIN, create `.dev.vars` (git-ignored) containing `OWNER_PIN=` and `CASHIER_PIN=` lines with your chosen PINs.

## Known limitations / still to confirm with the station

- **Fuel names and prices are placeholders** (Regular 600, Normal 750,
  Premium 900, Super 1250, Diesel 650 IQD/L). They must be replaced with the station's
  real grades and prices — the plan is to trim v1 against the station's
  existing Excel sheet once it is available.
- **Kurdish and Arabic translations are provisional** and need checking by a
  native speaker (ideally station staff) before relying on them.
- Customers usually order by **money amount** (Ahmed, 2026-12-30), so
  amount is the till's default/first entry mode; litres is one tap away.
- Two role PINs (owner/cashier), no per-person accounts; undo/delete
  requests and approvals are audit-logged by role. No offline mode, no
  tank/delivery tracking — deliberate v1 scope, to revisit after feedback.
- Dates/times are stored in UTC and displayed in the device's timezone;
  "today" in the owner view and exports uses the UTC date, which can differ
  from the station's local date near midnight.

## Events API (for Muse notifications)

`GET /api/events?since_id=<last_seen_event_id>&limit=50` returns recent
events in ascending id order: `sale_created`, `delete_requested`,
`delete_approved`, `delete_rejected`, `deleted_by_owner`. Each event has
`event_id`, `type`, `actor_role`, `created_at`, `sale_id`, and a sale
snapshot (`fuel_name`, `litres`, `amount_iqd`, `payment`, `shift_id`).
Poll with the last `latest_event_id` you saw as the next `since_id`.

Auth: `Authorization: Bearer <EVENTS_TOKEN>` where `EVENTS_TOKEN` is a
Cloudflare Pages secret (Settings → Variables and Secrets), or an owner
session cookie. Cashier sessions are rejected. If `EVENTS_TOKEN` is not set
and there is no owner session, the endpoint fails closed with
`503 events_not_configured`. Never commit the token to this repo.

## Daily summary API (for Ahmed's Muse)

`GET /api/summary?date=YYYY-MM-DD` answers "how many litres of each fuel
were sold, and how much money was made that day?" Omit `date` for today,
or use `?from=YYYY-MM-DD&to=YYYY-MM-DD` for a range. Days are station
days in **Asia/Baghdad** (UTC+3, no DST): a Baghdad day runs
21:00 UTC the previous evening to 21:00 UTC. (The till UI's "today"
still uses the UTC date; the summary endpoint is the Baghdad-correct
one for reporting.)

Response: `date` (or `from`/`to`), `timezone`, `fuels[]`
(`fuel_name`, `litres`, `amount_iqd`, `sales`), `totals`
(`litres`, `amount_iqd`, `sales`), `payments[]`
(`payment`, `amount_iqd`, `sales`), and `pending_delete_requests`
(`sales`, `amount_iqd`). Voided sales are excluded;
delete-requested-but-not-yet-approved sales still count, matching the
till totals rule.

Auth is the same as the events API: `Authorization: Bearer
<EVENTS_TOKEN>` or an owner session. Cashier sessions and unauthenticated
calls are rejected; if `EVENTS_TOKEN` is unset the endpoint fails closed
with `503 events_not_configured`.

## Recording a sale via Muse

Ahmed can tell his Muse e.g. "50 litres Super cash" and it records the
sale: `POST /api/sales` with `Authorization: Bearer <EVENTS_TOKEN>`
(same secret as events/summary; owner session also works, cashier
sessions are rejected on this path). Body fields: `fuel` (name,
case-insensitive) or `fuelId`; `litres` and/or `amountIqd` (the missing
one is computed from the fuel's current price, same as the till);
`payment` (`cash` default, `card`, `credit`); optional `created_at`
ISO timestamp (defaults to now); optional `client_request_id` —
retries with the same id return the original sale with
`deduped: true` instead of double-recording. The sale is audit-logged
as `sale_created` by actor `muse`, so it appears in the events feed and
daily summary like any till sale.

## Keyless Muse API (owner-accepted risk)

For Ahmed's Muse, which cannot accept a secret token in chat, the same
summary / sale-recording / events handlers are also exposed without any
key: `GET /api/claude/summary?date=YYYY-MM-DD` (or `from`/`to`),
`POST /api/claude/sales` (same body as Muse recording above, including
`client_request_id` dedupe), and `GET /api/claude/events?since_id=N`.
Robin-Kevin explicitly accepted the risk on 2026-12-30 after being
warned: anyone who knows these URLs can read station totals/events and
record sales. Nothing else is keyless — settings, reset, export, shift
close, delete approval and login still require the owner/cashier PINs,
and the token endpoints above are unchanged. Basic abuse guards apply
(body ≤ 4 KB, litres ≤ 100,000, amount ≤ 100,000,000 IQD, `created_at`
within the last 90 days).
