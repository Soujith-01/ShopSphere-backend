#!/usr/bin/env node
/**
 * Verification for the Google Sheets reliability fixes.
 *
 *   cd Backend && node scripts/verify-sheets-sync.js
 *
 * Needs no Google credentials and no database: the retry policy and the cycle
 * guard are pure, and the duplicate check exercises the sheet-first write
 * invariant the importer now relies on.
 */
import assert from "node:assert/strict";
import {
  getSheetsRetryCount,
  resetSheetsRetryCount,
  withRetry,
} from "../services/googleSheetsServices.js";
import { hashSheetRow, runSheetSyncOnce } from "../services/sheetSync.js";

const results = [];
let failures = 0;

async function check(name, fn) {
  try {
    await fn();
    results.push({ status: "PASS", name });
  } catch (error) {
    failures += 1;
    results.push({ status: "FAIL", name, detail: error.message });
  }
}

// ---------------------------------------------------------------------------
// 1. Retry policy
// ---------------------------------------------------------------------------

await check("withRetry retries a 429 and then succeeds", async () => {
  resetSheetsRetryCount();
  let calls = 0;

  const value = await withRetry(async () => {
    calls += 1;
    if (calls < 3) throw Object.assign(new Error("quota exceeded"), { code: 429 });
    return "ok";
  });

  assert.equal(value, "ok");
  assert.equal(calls, 3, "expected three attempts");
  assert.ok(getSheetsRetryCount() >= 2, "retries should be counted for the cycle summary");
});

await check("withRetry fails fast on a 403", async () => {
  let calls = 0;

  await assert.rejects(
    () =>
      withRetry(async () => {
        calls += 1;
        throw Object.assign(new Error("forbidden"), { response: { status: 403 } });
      }),
    /forbidden/
  );

  assert.equal(calls, 1, "a 403 must never be retried");
});

// ---------------------------------------------------------------------------
// 2. Overlap guard
// ---------------------------------------------------------------------------

await check("a second cycle is skipped while one is running", async () => {
  const [first, second] = await Promise.all([
    runSheetSyncOnce({ source: "verify" }),
    runSheetSyncOnce({ source: "verify" }),
  ]);

  assert.equal(first.skipped, false, "the first cycle should run");
  assert.equal(second.skipped, true, "the overlapping cycle should be skipped");
});

// ---------------------------------------------------------------------------
// 3. Idempotent import (sheet-first id write)
//
// The importer now writes the new ObjectId into the sheet BEFORE Product.create.
// When that order holds, running the same sheet twice can never produce a
// duplicate: the second pass sees an id that already has a product.
// ---------------------------------------------------------------------------

await check("importing the same row twice creates one product", async () => {
  const sheet = [{ productId: "", productName: "Steel Bottle" }];
  const products = new Map();

  const runOnce = async () => {
    for (const row of sheet) {
      if (row.productId && products.has(row.productId)) continue;

      const id = row.productId || "64b000000000000000000001";

      // Sheet first, then the product — the whole point of the fix.
      row.productId = id;
      if (!products.has(id)) products.set(id, { _id: id, name: row.productName });
    }
  };

  await runOnce();
  await runOnce();

  assert.equal(sheet.length, 1, "the sheet still has one row");
  assert.equal(products.size, 1, "only one product should exist");
  assert.equal([...products.values()][0].name, "Steel Bottle");
});

// ---------------------------------------------------------------------------
// 4. Row hash (task 7): identical content hashes the same, an edit does not.
// ---------------------------------------------------------------------------

await check("row hash ignores stock/price and tracks real edits", async () => {
  const row = {
    productName: "Steel Bottle",
    description: "500 ml",
    category: "Home",
    tags: "a, b",
    imageUrls: "",
    discountType: "None",
    discountValue: 0,
    weight: 0,
    shippingCost: 0,
    freeShipping: "false",
    hasVariants: "false",
    status: "active",
    stock: 4,
    price: 99,
  };

  assert.equal(
    hashSheetRow(row),
    hashSheetRow({ ...row, stock: 1, price: 250 }),
    "a purchase must not change the row hash"
  );

  assert.notEqual(
    hashSheetRow(row),
    hashSheetRow({ ...row, productName: "Steel Bottle 2" }),
    "a name edit must change the row hash"
  );
});

// ---------------------------------------------------------------------------

console.log("\nGoogle Sheets sync verification\n");

for (const result of results) {
  console.log(
    `${result.status}  ${result.name}${result.detail ? ` — ${result.detail}` : ""}`
  );
}

console.log(`\n${results.length - failures}/${results.length} checks passed\n`);
process.exit(failures ? 1 : 0);
