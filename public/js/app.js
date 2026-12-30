import { LANGUAGES, t } from "./i18n.js";
import {
  DENOMINATIONS,
  amountForLitres,
  litresForAmount,
  countedCash,
  shiftBalance,
  summariseSales,
  formatIqd,
  formatLitres,
} from "./logic.js";
import { buildXlsx } from "./xlsx.js";

// Relative API base so the app works at a domain root and under a subpath
// (e.g. robillionair.com/ahmed-ulator/). Treats a trailing path segment
// without a slash as the app directory.
const APP_BASE = (() => {
  let path = window.location.pathname;
  if (path.endsWith("/index.html")) path = path.slice(0, -"index.html".length);
  if (!path.endsWith("/")) path += "/";
  return path;
})();

async function api(path, options = {}) {
  const res = await fetch(`${APP_BASE}api/${path}`, {
    headers: { "content-type": "application/json" },
    ...options,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

const state = {
  lang: localStorage.getItem("ahmed-ulator-lang") || "en",
  data: null,
  selectedFuelId: null,
  mode: "amount" // customers usually order by money amount (Ahmed, 2026-12-30),
  entry: "",
  payment: "cash",
  exportRange: "month",
  role: null,
  draftFuels: null, // owner-editable copy while in Settings
};

const $ = (sel) => document.querySelector(sel);
const $$ = (sel) => [...document.querySelectorAll(sel)];
const tr = (key) => t(state.lang, key);

function esc(text) {
  return String(text ?? "").replace(/[&<>"']/g, (c) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  })[c]);
}

function applyLanguage() {
  const lang = LANGUAGES.find((l) => l.code === state.lang) || LANGUAGES[0];
  document.documentElement.lang = lang.code;
  document.documentElement.dir = lang.dir;
  $$("[data-i18n]").forEach((el) => {
    el.textContent = tr(el.dataset.i18n);
  });
  $$(".lang-switch button").forEach((btn) => {
    btn.classList.toggle("active", btn.dataset.lang === state.lang);
  });
  localStorage.setItem("ahmed-ulator-lang", state.lang);
}

function selectedFuel() {
  return state.data?.fuels.find((f) => f.id === state.selectedFuelId) || state.data?.fuels[0];
}

function currentSale() {
  const fuel = selectedFuel();
  if (!fuel) return { litres: 0, amount: 0 };
  const value = parseFloat(state.entry) || 0;
  if (state.mode === "amount") {
    return { litres: litresForAmount(value, fuel.price_per_litre), amount: Math.round(value) };
  }
  return { litres: value, amount: amountForLitres(value, fuel.price_per_litre) };
}

function renderTill() {
  const { fuels, shiftSales, todaySales } = state.data;
  $("#fuel-tiles").innerHTML = fuels
    .map(
      (fuel) => `
      <button class="fuel-tile ${fuel.id === selectedFuel().id ? "selected" : ""}" data-fuel="${fuel.id}">
        <span class="fuel-name">${esc(fuel.name)}</span>
        <span class="fuel-price">${formatIqd(fuel.price_per_litre)}${tr("perLitre")}</span>
      </button>`
    )
    .join("");
  $$("#fuel-tiles .fuel-tile").forEach((tile) => {
    tile.addEventListener("click", () => {
      state.selectedFuelId = Number(tile.dataset.fuel);
      renderTill();
    });
  });

  $$("#mode-switch button").forEach((btn) =>
    btn.classList.toggle("active", btn.dataset.mode === state.mode)
  );
  $$("#payment-switch button").forEach((btn) =>
    btn.classList.toggle("active", btn.dataset.payment === state.payment)
  );

  const presets = state.mode === "litres" ? [10, 20, 30, 50] : [5000, 10000, 20000, 50000];
  $("#presets").innerHTML = presets
    .map(
      (v) =>
        `<button data-preset="${v}">${state.mode === "litres" ? `${v} L` : v.toLocaleString("en-US")}</button>`
    )
    .join("");
  $$("#presets button").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.entry = btn.dataset.preset;
      renderTill();
    });
  });

  $("#entry-value").textContent = state.entry || "0";
  $("#entry-unit").textContent = state.mode === "litres" ? "L" : "IQD";

  const sale = currentSale();
  $("#ticket-fuel").textContent = selectedFuel() ? selectedFuel().name : "—";
  $("#ticket-litres").textContent = formatLitres(sale.litres);
  $("#ticket-due").textContent = formatIqd(sale.amount);
  const addBtn = $("#add-sale");
  addBtn.textContent = `${tr("addSale")} · ${formatIqd(sale.amount)}`;
  addBtn.disabled = sale.amount <= 0 || sale.litres <= 0;

  $("#shift-total").textContent = formatIqd(summariseSales(shiftSales).total);
  $("#today-total").textContent = formatIqd(summariseSales(todaySales).total);

  $("#recent-sales").innerHTML = shiftSales.length
    ? shiftSales
        .map(
          (s) => `
        <div class="row">
          <div>
            <div class="row-main">${esc(s.fuel_name)} · ${formatLitres(s.litres)}</div>
            <div class="row-sub">${tr(s.payment)} · ${new Date(s.created_at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}</div>
          </div>
          <span class="row-amount">${formatIqd(s.amount_iqd)}</span>
          ${s.delete_requested_at
            ? `<span class="badge">${tr("waitingAhmed")}</span>`
            : `<button data-delete="${s.id}">${state.role === "owner" ? tr("undo") : tr("requestUndo")}</button>`}
        </div>`
        )
        .join("")
    : `<p class="muted">${tr("noSales")}</p>`;
  $$("#recent-sales [data-delete]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      btn.disabled = true;
      try {
        const result = await api(`sales/${btn.dataset.delete}`, { method: "DELETE" });
        await refresh();
        if (result.pendingApproval) showMessage("#till-message", tr("undoRequested"));
      } catch {
        btn.disabled = false;
        showMessage("#till-message", tr("error"));
      }
    });
  });
}

function buildKeypad() {
  const keys = ["1", "2", "3", "4", "5", "6", "7", "8", "9", ".", "0", "⌫"];
  $("#keypad").innerHTML = keys.map((k) => `<button data-key="${k}">${k}</button>`).join("");
  $$("#keypad button").forEach((btn) => {
    btn.addEventListener("click", () => {
      const key = btn.dataset.key;
      if (key === "⌫") state.entry = state.entry.slice(0, -1);
      else if (key === ".") {
        if (state.mode === "litres" && !state.entry.includes(".")) state.entry += state.entry ? "." : "0.";
      } else if (state.entry.replace(".", "").length < 9) {
        state.entry = state.entry === "0" ? key : state.entry + key;
      }
      renderTill();
    });
  });
}

function denominationCounts() {
  const counts = {};
  $$("#denominations input").forEach((input) => {
    counts[input.dataset.denom] = Number(input.value) || 0;
  });
  return counts;
}

function renderEndShift() {
  const { shiftSales, fuels } = state.data;
  const summary = summariseSales(shiftSales);
  const fuelRows = Object.entries(summary.byFuel)
    .map(
      ([name, f]) =>
        `<div class="row"><span class="row-main">${esc(name)}</span><span>${formatLitres(f.litres)}</span><span class="row-amount">${formatIqd(f.total)}</span></div>`
    )
    .join("");
  $("#shift-review").innerHTML = `
    ${fuelRows || `<p class="muted">${tr("noSales")}</p>`}
    <div class="row"><span>${tr("cashSales")}</span><span class="row-amount">${formatIqd(summary.byPayment.cash)}</span></div>
    <div class="row"><span>${tr("cardTotal")}</span><span class="row-amount">${formatIqd(summary.byPayment.card)}</span></div>
    <div class="row"><span>${tr("creditTotal")}</span><span class="row-amount">${formatIqd(summary.byPayment.credit)}</span></div>
    <div class="row"><span class="row-main">${tr("total")} · ${summary.count} ${tr("salesCount")}</span><span class="row-amount">${formatIqd(summary.total)}</span></div>`;

  if (!$("#denominations").children.length) {
    $("#denominations").innerHTML = DENOMINATIONS.map(
      (d) => `
      <label class="field-row denom-row">
        <span>${d.toLocaleString("en-US")} IQD</span>
        <input type="number" inputmode="numeric" min="0" value="0" data-denom="${d}" />
      </label>`
    ).join("");
    $$("#denominations input").forEach((input) => input.addEventListener("input", renderBalance));
    $("#expenses-input").addEventListener("input", renderBalance);
  }

  if (!$("#meters").children.length) {
    $("#meters").innerHTML =
      `<div class="meter-row muted"><span></span><span>${tr("meterOpening")}</span><span>${tr("meterClosing")}</span></div>` +
      fuels
        .map(
          (fuel) => `
        <div class="meter-row">
          <span class="row-main">${esc(fuel.name)}</span>
          <input type="number" inputmode="decimal" min="0" data-meter-open="${fuel.id}" />
          <input type="number" inputmode="decimal" min="0" data-meter-close="${fuel.id}" />
        </div>`
        )
        .join("");
    $$("#meters input").forEach((input) => input.addEventListener("input", renderBalance));
  }
  renderBalance();
}

function meterReadings() {
  return state.data.fuels.map((fuel) => {
    const opening = parseFloat($(`[data-meter-open="${fuel.id}"]`)?.value);
    const closing = parseFloat($(`[data-meter-close="${fuel.id}"]`)?.value);
    return {
      fuel_id: fuel.id,
      fuel_name: fuel.name,
      opening: Number.isFinite(opening) ? opening : null,
      closing: Number.isFinite(closing) ? closing : null,
    };
  });
}

function renderBalance() {
  const summary = summariseSales(state.data.shiftSales);
  const counted = countedCash(denominationCounts());
  const expenses = Number($("#expenses-input").value) || 0;
  const { expectedCash, difference, balanced } = shiftBalance({
    cashSales: summary.byPayment.cash,
    expenses,
    counted,
  });
  const diffLabel = balanced ? tr("balanced") : difference > 0 ? tr("over") : tr("short");
  const meterRows = meterReadings()
    .filter((m) => m.opening !== null && m.closing !== null)
    .map((m) => {
      const meterLitres = Math.round((m.closing - m.opening) * 100) / 100;
      const recorded = summary.byFuel[m.fuel_name]?.litres || 0;
      return `<div class="row"><span>${esc(m.fuel_name)} · ${tr("meterLitres")}</span><span>${formatLitres(meterLitres)}</span><span class="muted">${tr("recordedLitres")}: ${formatLitres(recorded)}</span></div>`;
    })
    .join("");
  $("#balance-box").innerHTML = `
    <div class="balance-line"><span>${tr("expectedCash")}</span><strong>${formatIqd(expectedCash)}</strong></div>
    <div class="balance-line"><span>${tr("countedCash")}</span><strong>${formatIqd(counted)}</strong></div>
    <div class="balance-line"><span>${tr("difference")} · ${diffLabel}</span>
      <span class="balance-diff ${balanced ? "good" : "bad"}">${difference > 0 ? "+" : ""}${formatIqd(difference)}</span></div>
    ${meterRows}`;
  $("#reason-row").hidden = balanced;
}

function renderOwner() {
  const { todaySales, history } = state.data;
  const pending = state.data.pendingDeleteRequests || [];
  $("#pending-panel").hidden = state.role !== "owner" || pending.length === 0;
  $("#pending-list").innerHTML = pending
    .map(
      (s) => `
      <div class="row">
        <div>
          <div class="row-main">${esc(s.fuel_name)} · ${formatLitres(s.litres)}</div>
          <div class="row-sub">${tr(s.payment)} · ${new Date(s.created_at).toLocaleString()}</div>
        </div>
        <span class="row-amount">${formatIqd(s.amount_iqd)}</span>
        <button data-approve="${s.id}">${tr("approve")}</button>
        <button data-reject="${s.id}">${tr("reject")}</button>
      </div>`
    )
    .join("");
  $$("#pending-list [data-approve], #pending-list [data-reject]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      btn.disabled = true;
      const action = btn.dataset.approve ? "approve-delete" : "reject-delete";
      const id = btn.dataset.approve || btn.dataset.reject;
      try {
        await api(`sales/${id}/${action}`, { method: "POST", body: "{}" });
        await refresh();
      } catch {
        btn.disabled = false;
        alert(tr("error"));
      }
    });
  });
  const summary = summariseSales(todaySales);
  $("#owner-today").innerHTML = `
    <div class="row"><span class="row-main">${tr("total")} · ${summary.count} ${tr("salesCount")}</span><span class="row-amount">${formatIqd(summary.total)}</span></div>
    <div class="row"><span>${tr("cash")}</span><span>${formatIqd(summary.byPayment.cash)}</span></div>
    <div class="row"><span>${tr("card")}</span><span>${formatIqd(summary.byPayment.card)}</span></div>
    <div class="row"><span>${tr("credit")}</span><span>${formatIqd(summary.byPayment.credit)}</span></div>
    <div class="row"><span>${tr("litres")}</span><span>${formatLitres(summary.litres)}</span></div>`;

  $("#history-list").innerHTML = history.length
    ? history
        .map((shift) => {
          const diff = shift.difference ?? 0;
          const diffText = diff === 0 ? tr("balanced") : `${diff > 0 ? "+" : ""}${formatIqd(diff)}`;
          return `
          <div class="row">
            <div>
              <div class="row-main">${shift.closed_at ? new Date(shift.closed_at).toLocaleString() : ""}</div>
              <div class="row-sub">${shift.sales_count} ${tr("salesCount")} · ${formatLitres(shift.sales_litres || 0)} · ${tr("difference")}: ${diffText}${shift.reason ? ` · ${esc(shift.reason)}` : ""}</div>
            </div>
            <span class="row-amount">${formatIqd(shift.sales_total || 0)}</span>
          </div>`;
        })
        .join("")
    : `<p class="muted">${tr("noHistory")}</p>`;
}

function renderSettings() {
  const { settings, fuels } = state.data;
  $("#station-name").value = settings.stationName;
  $("#station-location").value = settings.stationLocation;
  if (!state.draftFuels) {
    state.draftFuels = fuels.map((f) => ({ id: f.id, name: f.name, price_per_litre: f.price_per_litre, active: true }));
  }
  $("#fuel-settings").innerHTML = state.draftFuels
    .map(
      (fuel, i) => `
      <div class="fuel-setting-row">
        <input type="text" value="${esc(fuel.name)}" data-draft-name="${i}" aria-label="${tr("fuelName")}" />
        <input type="number" inputmode="numeric" min="0" value="${fuel.price_per_litre}" data-draft-price="${i}" aria-label="${tr("pricePerLitre")}" />
        <button data-remove-fuel="${i}">${tr("removeFuel")}</button>
      </div>`
    )
    .join("");
  $$("#fuel-settings [data-draft-name]").forEach((input) =>
    input.addEventListener("input", () => (state.draftFuels[Number(input.dataset.draftName)].name = input.value))
  );
  $$("#fuel-settings [data-draft-price]").forEach((input) =>
    input.addEventListener("input", () => (state.draftFuels[Number(input.dataset.draftPrice)].price_per_litre = Number(input.value) || 0))
  );
  $$("#fuel-settings [data-remove-fuel]").forEach((btn) =>
    btn.addEventListener("click", () => {
      state.draftFuels.splice(Number(btn.dataset.removeFuel), 1);
      renderSettings();
    })
  );
}

function renderHeader() {
  const { settings } = state.data;
  const label = settings.stationName
    ? settings.stationName + (settings.stationLocation ? ` · ${settings.stationLocation}` : "")
    : tr("demoStation");
  $("#station-label").textContent = label;
  const badge = $("#demo-badge");
  badge.hidden = !settings.demo;
  badge.textContent = tr("demoBadge");
}

function renderAll() {
  applyLanguage();
  if (state.data.role) state.role = state.data.role;
  const isOwner = state.role === "owner";
  $$(".tab").forEach((tab) => {
    if (tab.dataset.view === "owner" || tab.dataset.view === "settings") tab.hidden = !isOwner;
  });
  const pendingCount = (state.data.pendingDeleteRequests || []).length;
  const badge = $("#pending-badge");
  badge.hidden = !isOwner || pendingCount === 0;
  badge.textContent = pendingCount ? String(pendingCount) : "";
  renderHeader();
  renderTill();
  renderEndShift();
  renderOwner();
  renderSettings();
}

async function refresh() {
  state.data = await api("state");
  if (!state.selectedFuelId && state.data.fuels.length) {
    state.selectedFuelId = state.data.fuels[0].id;
  }
  renderAll();
}

function showMessage(selector, text) {
  const el = $(selector);
  el.textContent = text;
  el.hidden = false;
  setTimeout(() => (el.hidden = true), 4000);
}

function exportDates() {
  const today = new Date();
  const iso = (d) => d.toISOString().slice(0, 10);
  if (state.exportRange === "today") return { from: iso(today), to: iso(today) };
  if (state.exportRange === "week") {
    const start = new Date(today);
    start.setDate(today.getDate() - ((today.getDay() + 6) % 7));
    return { from: iso(start), to: iso(today) };
  }
  if (state.exportRange === "custom") {
    return { from: $("#export-from").value || iso(today), to: $("#export-to").value || iso(today) };
  }
  const start = new Date(today.getFullYear(), today.getMonth(), 1);
  return { from: iso(start), to: iso(today) };
}

async function downloadExcel() {
  const { from, to } = exportDates();
  const data = await api(`export?from=${from}&to=${to}`);
  const shiftRows = [
    ["Shift ID", "Status", "Opened", "Closed", "Sales", "Litres", "Total IQD", "Cash IQD", "Card IQD", "Credit IQD", "Counted cash IQD", "Expected cash IQD", "Difference IQD", "Expenses IQD", "Reason"],
    ...data.shifts.map((s) => [
      s.id, s.status, s.opened_at, s.closed_at || "", s.sales_count, s.sales_litres,
      s.sales_total, s.cash_total, s.card_total, s.credit_total,
      s.counted_cash ?? "", s.expected_cash ?? "", s.difference ?? "", s.expenses ?? 0, s.reason || "",
    ]),
  ];
  const saleRows = [
    ["Sale ID", "Shift ID", "Date/time", "Fuel", "Price per litre IQD", "Litres", "Amount IQD", "Payment"],
    ...data.sales.map((s) => [s.id, s.shift_id, s.created_at, s.fuel_name, s.price_per_litre, s.litres, s.amount_iqd, s.payment]),
  ];
  const bytes = buildXlsx([
    { name: "Shifts", rows: shiftRows },
    { name: "Sales", rows: saleRows },
  ]);
  const blob = new Blob([bytes], {
    type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  });
  const link = document.createElement("a");
  link.href = URL.createObjectURL(blob);
  link.download = `ahmed-ulator-${from}-to-${to}.xlsx`;
  link.click();
  URL.revokeObjectURL(link.href);
}

function wireEvents() {
  $$(".lang-switch button").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.lang = btn.dataset.lang;
      // Rebuild dynamic panels so their labels switch too.
      $("#denominations").innerHTML = "";
      $("#meters").innerHTML = "";
      renderAll();
    });
  });

  $$(".tab").forEach((tab) => {
    tab.addEventListener("click", () => {
      $$(".tab").forEach((t2) => t2.classList.toggle("active", t2 === tab));
      ["till", "endshift", "owner", "settings"].forEach((view) => {
        $(`#view-${view}`).hidden = view !== tab.dataset.view;
      });
      if (tab.dataset.view === "endshift") renderEndShift();
      if (tab.dataset.view === "owner") renderOwner();
      window.scrollTo(0, 0);
    });
  });

  $$("#mode-switch button").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.mode = btn.dataset.mode;
      state.entry = "";
      renderTill();
    });
  });
  $$("#payment-switch button").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.payment = btn.dataset.payment;
      renderTill();
    });
  });

  $("#add-sale").addEventListener("click", async () => {
    const fuel = selectedFuel();
    const value = parseFloat(state.entry) || 0;
    const payload =
      state.mode === "amount"
        ? { fuelId: fuel.id, amountIqd: Math.round(value), payment: state.payment }
        : { fuelId: fuel.id, litres: value, payment: state.payment };
    try {
      await api("sales", { method: "POST", body: JSON.stringify(payload) });
      state.entry = "";
      await refresh();
      showMessage("#till-message", tr("saleAdded"));
    } catch {
      showMessage("#till-message", tr("error"));
    }
  });

  $("#close-shift").addEventListener("click", async () => {
    const counted = countedCash(denominationCounts());
    try {
      await api("shift/close", {
        method: "POST",
        body: JSON.stringify({
          countedCash: counted,
          denominations: denominationCounts(),
          expenses: Number($("#expenses-input").value) || 0,
          reason: $("#reason-select").value || null,
          meters: meterReadings(),
        }),
      });
      $("#denominations").innerHTML = "";
      $("#meters").innerHTML = "";
      $("#expenses-input").value = "0";
      await refresh();
      showMessage("#endshift-message", tr("shiftClosed"));
    } catch {
      showMessage("#endshift-message", tr("error"));
    }
  });

  $$("#range-switch button").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.exportRange = btn.dataset.range;
      $$("#range-switch button").forEach((b) => b.classList.toggle("active", b === btn));
      $("#custom-range").hidden = state.exportRange !== "custom";
    });
  });
  $("#download-excel").addEventListener("click", () => downloadExcel().catch(() => alert(tr("error"))));

  $("#add-fuel").addEventListener("click", () => {
    if (!state.draftFuels) renderSettings();
    state.draftFuels.push({ name: "", price_per_litre: 0, active: true });
    renderSettings();
    const inputs = $$("#fuel-settings [data-draft-name]");
    inputs[inputs.length - 1]?.focus();
  });

  $("#save-settings").addEventListener("click", async () => {
    // Fuels removed from the draft are deactivated server-side; new rows
    // (no id) are inserted. Historical sales keep their snapshot.
    const draft = state.draftFuels || [];
    const keptIds = new Set(draft.filter((f) => f.id).map((f) => f.id));
    const fuels = [
      ...draft.filter((f) => f.name.trim()),
      ...state.data.fuels.filter((f) => !keptIds.has(f.id)).map((f) => ({ id: f.id, active: false })),
    ];
    try {
      await api("settings", {
        method: "PUT",
        body: JSON.stringify({
          stationName: $("#station-name").value,
          stationLocation: $("#station-location").value,
          fuels,
        }),
      });
      state.draftFuels = null;
      await refresh();
      showMessage("#settings-message", tr("saved"));
    } catch {
      showMessage("#settings-message", tr("error"));
    }
  });

  // Start fresh / Load demo: in-page two-tap confirm instead of window
  // confirm(), which some phone in-app browsers silently suppress — the
  // button looked dead. First tap arms it, second tap runs it, and the
  // result is always shown.
  const armable = (selector, demo, doneKey) => {
    const btn = $(selector);
    let armed = false;
    let timer = null;
    btn.addEventListener("click", async () => {
      if (!armed) {
        armed = true;
        btn.dataset.label = btn.textContent;
        btn.textContent = tr("confirmFreshTap");
        timer = setTimeout(() => {
          armed = false;
          btn.textContent = btn.dataset.label;
        }, 5000);
        return;
      }
      clearTimeout(timer);
      armed = false;
      btn.disabled = true;
      try {
        await api("reset", { method: "POST", body: JSON.stringify({ demo }) });
        $("#denominations").innerHTML = "";
        $("#meters").innerHTML = "";
        state.draftFuels = null;
        await refresh();
        showMessage("#settings-message", tr(doneKey));
      } catch {
        showMessage("#settings-message", tr("error"));
      } finally {
        btn.disabled = false;
        btn.textContent = btn.dataset.label || btn.textContent;
      }
    });
  };
  armable("#start-fresh", false, "freshDone");
  armable("#load-demo", true, "demoLoaded");

  $("#switch-user").addEventListener("click", async () => {
    await api("logout", { method: "POST", body: "{}" }).catch(() => {});
    window.location.reload();
  });
}

async function init() {
  applyLanguage();
  buildKeypad();
  wireEvents();
  const auth = await api("auth").catch(() => ({ pinRequired: false, authed: true }));
  state.role = auth.role || null;
  if (auth.pinRequired && !auth.authed) {
    $("#pin-screen").hidden = false;
    document.body.classList.add("pin-open");
    window.scrollTo(0, 0);
    const pinInput = $("#pin-input");
    const pinSubmit = $("#pin-submit");
    let submitting = false;
    const submit = async () => {
      if (submitting || !pinInput.value) return;
      submitting = true;
      pinSubmit.disabled = true;
      $("#pin-error").hidden = true;
      try {
        const login = await api("login", { method: "POST", body: JSON.stringify({ pin: pinInput.value }) });
        state.role = login.role || null;
        pinInput.blur(); // dismiss the phone keyboard before showing the till
        $("#pin-screen").hidden = true;
        document.body.classList.remove("pin-open");
        $("#app").hidden = false;
        window.scrollTo(0, 0);
        await refresh();
        window.scrollTo(0, 0);
      } catch {
        const err = $("#pin-error");
        err.textContent = tr("wrongPin");
        err.hidden = false;
        pinInput.value = "";
        pinInput.focus();
      } finally {
        submitting = false;
        pinSubmit.disabled = false;
      }
    };
    $("#pin-form").addEventListener("submit", (e) => {
      e.preventDefault();
      submit();
    });
    const pinLength = auth.pinLength > 0 ? auth.pinLength : 4;
    pinInput.addEventListener("input", () => {
      // Digits only; unlock as soon as the PIN is complete, so there is no
      // hunting for the Unlock button above the phone keyboard.
      pinInput.value = pinInput.value.replace(/\D/g, "");
      $("#pin-error").hidden = true;
      if (pinInput.value.length === pinLength) submit();
    });
    return;
  }
  $("#app").hidden = false;
  await refresh();
}

init().catch(() => {
  $("#app").hidden = false;
  document.querySelector("main").innerHTML = `<div class="panel"><p class="error-text">${tr("error")}</p></div>`;
});
