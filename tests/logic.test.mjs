import { test } from "node:test";
import assert from "node:assert/strict";
import {
  amountForLitres,
  litresForAmount,
  countedCash,
  shiftBalance,
  summariseSales,
} from "../public/js/logic.js";
import { buildXlsx, crc32 } from "../public/js/xlsx.js";

test("sale by litres: 50 L Regular at 600 IQD/L = 30,000 IQD", () => {
  assert.equal(amountForLitres(50, 600), 30000);
});

test("sale by amount: 25,000 IQD of Normal at 750 IQD/L = 33.33 L", () => {
  assert.equal(litresForAmount(25000, 750), 33.33);
});

test("amount/litres round trip stays within rounding", () => {
  const litres = litresForAmount(20000, 750);
  assert.ok(Math.abs(amountForLitres(litres, 750) - 20000) <= 5);
});

test("counted cash from denominations", () => {
  assert.equal(countedCash({ 50000: 2, 10000: 3, 500: 4, 250: 2 }), 132500);
  assert.equal(countedCash({}), 0);
});

test("shift balance: expected = cash sales - expenses", () => {
  const balanced = shiftBalance({ cashSales: 1211800, expenses: 10000, counted: 1201800 });
  assert.equal(balanced.expectedCash, 1201800);
  assert.equal(balanced.difference, 0);
  assert.equal(balanced.balanced, true);

  const short = shiftBalance({ cashSales: 100000, expenses: 0, counted: 95000 });
  assert.equal(short.difference, -5000);
  assert.equal(short.balanced, false);
});

test("summarise sales by payment and fuel", () => {
  const summary = summariseSales([
    { fuel_name: "Regular", litres: 50, amount_iqd: 30000, payment: "cash" },
    { fuel_name: "Normal", litres: 20, amount_iqd: 15000, payment: "card" },
    { fuel_name: "Regular", litres: 10, amount_iqd: 6000, payment: "cash" },
  ]);
  assert.equal(summary.count, 3);
  assert.equal(summary.total, 51000);
  assert.equal(summary.litres, 80);
  assert.equal(summary.byPayment.cash, 36000);
  assert.equal(summary.byPayment.card, 15000);
  assert.equal(summary.byFuel.Regular.litres, 60);
});

test("xlsx writer produces a ZIP package with workbook parts", () => {
  const bytes = buildXlsx([
    { name: "Shifts", rows: [["Shift ID", "Total IQD"], [1, 51000]] },
    { name: "Sales", rows: [["Fuel", "Litres"], ["Regular & <Co>", 50]] },
  ]);
  // ZIP local file header signature "PK\x03\x04"
  assert.deepEqual([...bytes.slice(0, 4)], [0x50, 0x4b, 0x03, 0x04]);
  const text = new TextDecoder().decode(bytes);
  assert.ok(text.includes("[Content_Types].xml"));
  assert.ok(text.includes("xl/workbook.xml"));
  assert.ok(text.includes("xl/worksheets/sheet1.xml"));
  assert.ok(text.includes("xl/worksheets/sheet2.xml"));
  assert.ok(text.includes("Regular &amp; &lt;Co&gt;")); // XML-escaped
  // End of central directory signature "PK\x05\x06"
  assert.deepEqual([...bytes.slice(-22, -18)], [0x50, 0x4b, 0x05, 0x06]);
});

test("crc32 matches known vector", () => {
  // CRC-32 of "123456789" is 0xCBF43926.
  assert.equal(crc32(new TextEncoder().encode("123456789")), 0xcbf43926);
});
