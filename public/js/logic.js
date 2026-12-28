// Shared money/fuel math. Used by the browser UI and the Node tests.
// All money is Iraqi dinar (IQD), rounded to whole dinars.

export const DENOMINATIONS = [50000, 25000, 10000, 5000, 1000, 500, 250];

export function roundIqd(value) {
  return Math.round(Number(value) || 0);
}

export function roundLitres(value) {
  return Math.round((Number(value) || 0) * 100) / 100;
}

// Sale entered by litres -> amount due.
export function amountForLitres(litres, pricePerLitre) {
  return roundIqd(roundLitres(litres) * (Number(pricePerLitre) || 0));
}

// Sale entered by money amount -> litres dispensed.
export function litresForAmount(amountIqd, pricePerLitre) {
  const price = Number(pricePerLitre) || 0;
  if (price <= 0) return 0;
  return roundLitres(roundIqd(amountIqd) / price);
}

// Counted cash from denomination counts: { 50000: 3, 10000: 7, ... }
export function countedCash(counts) {
  let total = 0;
  for (const denom of DENOMINATIONS) {
    total += denom * (Number(counts?.[denom]) || 0);
  }
  return roundIqd(total);
}

// End-of-shift balance.
// Expected drawer cash = cash sales minus expenses paid out of the drawer.
// difference > 0 means extra cash in the drawer, < 0 means short.
export function shiftBalance({ cashSales = 0, expenses = 0, counted = 0 }) {
  const expectedCash = roundIqd(cashSales - expenses);
  const difference = roundIqd(counted - expectedCash);
  return { expectedCash, difference, balanced: difference === 0 };
}

export function summariseSales(sales) {
  const summary = {
    count: sales.length,
    litres: 0,
    total: 0,
    byPayment: { cash: 0, card: 0, credit: 0 },
    byFuel: {},
  };
  for (const sale of sales) {
    summary.litres = roundLitres(summary.litres + (Number(sale.litres) || 0));
    summary.total += roundIqd(sale.amount_iqd);
    if (summary.byPayment[sale.payment] !== undefined) {
      summary.byPayment[sale.payment] += roundIqd(sale.amount_iqd);
    }
    const key = sale.fuel_name || "Fuel";
    if (!summary.byFuel[key]) summary.byFuel[key] = { litres: 0, total: 0, count: 0 };
    summary.byFuel[key].litres = roundLitres(summary.byFuel[key].litres + (Number(sale.litres) || 0));
    summary.byFuel[key].total += roundIqd(sale.amount_iqd);
    summary.byFuel[key].count += 1;
  }
  return summary;
}

export function formatIqd(value) {
  return `${roundIqd(value).toLocaleString("en-US")} IQD`;
}

export function formatLitres(value) {
  return `${roundLitres(value).toLocaleString("en-US", { maximumFractionDigits: 2 })} L`;
}
