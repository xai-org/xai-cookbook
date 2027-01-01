import assert from "node:assert/strict";
import { test } from "node:test";
import type { Read } from "./receipts.ts";

// The module creates a client on import. These tests only compare local reads.
if (!process.env.XAI_API_KEY && !process.env.GROK_API_KEY) process.env.XAI_API_KEY = "unused";
const { compareReads, Receipt } = await import("./receipts.ts");

function read(currency: string, amount: number, quantity = 1): Read {
  const receipt = Receipt.parse({
    vendor: "Market", date: "2026-01-01", currency,
    line_items: [{ description: "Rice", quantity, unit_price: null, amount }],
    subtotal: amount, tax: 0, tax_included: false, tip: 0, total: amount,
  });
  return { receipt, problems: [], attempts: 1, cost: 0 };
}

function differences(a: Read, b: Read): string[] {
  return compareReads(a, b).disagreements.map(({ path }) => path);
}

test("one minor unit matters in each currency", () => {
  for (const [currency, unit] of [["KWD", 0.001], ["USD", 0.01], ["JPY", 1]] as const) {
    assert.deepEqual(differences(read(currency, 1), read(currency, 1 + unit)), ["subtotal", "total", "line_items.0.amount"]);
    assert.deepEqual(differences(read(currency, 1), read(currency, 1 + unit / 4)), []);
  }
});

test("a currency mismatch keeps the finer precision in either order", () => {
  const usd = read("USD", 1);
  const kwd = read("KWD", 1.001);
  const expected = ["currency", "subtotal", "total", "line_items.0.amount"];
  assert.deepEqual(differences(usd, kwd), expected);
  assert.deepEqual(differences(kwd, usd), expected);
});

test("quantities are independent of currency precision", () => {
  assert.deepEqual(differences(read("JPY", 100), read("JPY", 100, 1.001)), ["line_items.0.quantity"]);
});
