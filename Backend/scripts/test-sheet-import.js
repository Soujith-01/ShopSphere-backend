/**
 * End-to-end test of "type a product into the Google Sheet → it appears in the app".
 *
 * The real importer, conflict rule and models run against a local MongoDB; only
 * the Google network layer is faked (googleapis accepts a fetch implementation),
 * so no OAuth grant, no live spreadsheet and no API quota are involved.
 *
 *   node scripts/test-sheet-import.js
 *
 * Uses a throwaway database (`shopsphere_sheet_import_test`) and a throwaway
 * token file in the OS temp folder, both removed at the end.
 */
import "dotenv/config";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import mongoose from "mongoose";
import { PRODUCT_HEADERS } from "../services/sheetTabs.js";

const SPREADSHEET_ID = "OFFLINE_TEST_SHEET";
const DB_URI = process.env.SHEET_TEST_MONGO_URI || "mongodb://127.0.0.1:27017/shopsphere_sheet_import_test";

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "shopsphere-sheet-test-"));
const tokenPath = path.join(tempDir, "token.json");

// A token that is far from expiring, so the OAuth client never calls Google to
// refresh it and every request goes straight to the fake fetch below.
fs.writeFileSync(
  tokenPath,
  JSON.stringify({
    access_token: "offline-test-access-token",
    refresh_token: "offline-test-refresh-token",
    scope: "https://www.googleapis.com/auth/spreadsheets https://www.googleapis.com/auth/drive.file",
    token_type: "Bearer",
    expiry_date: Date.now() + 24 * 60 * 60 * 1000,
  })
);

process.env.GOOGLE_TOKEN_PATH = tokenPath;
process.env.MONGODB_URI = DB_URI;
process.env.SHEET_SYNC_ENABLED = "false";

// ---------------------------------------------------------------------------
// Fake spreadsheet
// ---------------------------------------------------------------------------

const sheet = { rows: [[...PRODUCT_HEADERS]] };

const columnIndex = (letters) =>
  [...letters].reduce((total, letter) => total * 26 + (letter.charCodeAt(0) - 64), 0) - 1;

const columnLetters = (index) => {
  let letters = "";
  let remaining = index + 1;
  while (remaining > 0) {
    const remainder = (remaining - 1) % 26;
    letters = String.fromCharCode(65 + remainder) + letters;
    remaining = Math.floor((remaining - 1) / 26);
  }
  return letters;
};

const rowOf = (rowNumber) => {
  const index = rowNumber - 1;
  while (sheet.rows.length <= index) sheet.rows.push([]);
  return sheet.rows[index];
};

// "Products!A:S", "Products!A2", "Products!A2:S2", "Products!C2"
function parseRange(range) {
  const match = String(range).match(/^([^!]+)!([A-Z]+)(\d+)?(?::([A-Z]+)(\d+)?)?$/);
  if (!match) throw new Error(`Unsupported range in test: ${range}`);
  const [, , startColumn, startRow, endColumn, endRow] = match;
  return {
    startColumn: columnIndex(startColumn),
    startRow: startRow ? Number(startRow) : null,
    endColumn: endColumn ? columnIndex(endColumn) : columnIndex(startColumn),
    endRow: endRow ? Number(endRow) : null,
  };
}

function readRange(range) {
  const parsed = parseRange(range);

  // Column span without row numbers ("A:S") means every row of the tab.
  if (parsed.startRow === null) {
    return sheet.rows.map((row) =>
      Array.from(
        { length: parsed.endColumn - parsed.startColumn + 1 },
        (_, offset) => row[parsed.startColumn + offset] ?? ""
      )
    );
  }

  const lastRow = parsed.endRow ?? parsed.startRow;
  const values = [];
  for (let rowNumber = parsed.startRow; rowNumber <= lastRow; rowNumber += 1) {
    const row = sheet.rows[rowNumber - 1] || [];
    values.push(
      Array.from(
        { length: parsed.endColumn - parsed.startColumn + 1 },
        (_, offset) => row[parsed.startColumn + offset] ?? ""
      )
    );
  }
  return values;
}

function writeRange(range, values) {
  const parsed = parseRange(range);
  const rows = values || [];

  rows.forEach((cells, offset) => {
    const row = rowOf((parsed.startRow ?? 1) + offset);
    cells.forEach((value, cellOffset) => {
      row[parsed.startColumn + cellOffset] = value;
    });
  });
}

const calls = [];

const json = (data, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json" },
  });

async function fakeGoogleFetch(url, options = {}) {
  const parsedUrl = new URL(String(url));
  const method = (options.method || "GET").toUpperCase();
  const decodedPath = decodeURIComponent(parsedUrl.pathname);
  const requestBody =
    typeof options.body === "string" ? JSON.parse(options.body) : options.body || {};

  calls.push({ method, path: decodedPath });

  if (/\/values:batchUpdate$/.test(decodedPath)) {
    for (const entry of requestBody.data || []) writeRange(entry.range, entry.values);
    return json({ spreadsheetId: SPREADSHEET_ID, totalUpdatedCells: 1, responses: [] });
  }

  if (/\/values:batchGet$/.test(decodedPath)) {
    const ranges = parsedUrl.searchParams.getAll("ranges");
    return json({
      spreadsheetId: SPREADSHEET_ID,
      valueRanges: ranges.map((range) => ({ range, values: readRange(range) })),
    });
  }

  const appendMatch = decodedPath.match(/\/values\/([^/]+):append$/);
  if (appendMatch && method === "POST") {
    const range = appendMatch[1];
    writeRange(range, requestBody.values || []);
    return json({ spreadsheetId: SPREADSHEET_ID, updates: { updatedRows: 1 } });
  }

  const valuesMatch = decodedPath.match(/\/values\/([^/]+)$/);
  if (valuesMatch) {
    const range = valuesMatch[1];
    if (method === "GET") {
      return json({ range, majorDimension: "ROWS", values: readRange(range) });
    }
    if (method === "PUT") {
      writeRange(range, requestBody.values);
      return json({ spreadsheetId: SPREADSHEET_ID, updatedRows: 1, updatedRange: range });
    }
  }

  if (/\/spreadsheets\/[^/]+$/.test(decodedPath)) {
    return json({
      spreadsheetId: SPREADSHEET_ID,
      sheets: [{ properties: { title: "Products", sheetId: 0 } }],
    });
  }

  throw new Error(`Unexpected Google API call in test: ${method} ${decodedPath}`);
}

// ---------------------------------------------------------------------------
// Test helpers
// ---------------------------------------------------------------------------

const results = [];

function check(name, condition, detail = "") {
  results.push({ name, ok: Boolean(condition), detail });
  console.log(`${condition ? "PASS" : "FAIL"}  ${name}${detail ? ` — ${detail}` : ""}`);
}

function rowValues(overrides = {}) {
  const values = {
    productId: "",
    sellerId: "",
    productName: "Sheet Imported Lamp",
    description: "A lamp typed straight into the seller's Google Sheet.",
    price: 1499,
    stock: 7,
    discountType: "None",
    discountValue: 0,
    category: "Electronics",
    tags: "lamp, lighting",
    imageUrls: "",
    weight: 500,
    shippingCost: 49,
    freeShipping: "false",
    hasVariants: "false",
    variants: "",
    status: "active",
    createdAt: "",
    updatedAt: "",
  };
  return PRODUCT_HEADERS.map((header) => (header in overrides ? overrides[header] : values[header]));
}

const cell = (rowNumber, header) => {
  const row = sheet.rows[rowNumber - 1] || [];
  return row[PRODUCT_HEADERS.indexOf(header)];
};

// ---------------------------------------------------------------------------
// Run
// ---------------------------------------------------------------------------

console.log("Google Sheets import — offline end-to-end test");
console.log(`  database:   ${DB_URI}`);
console.log(`  sheet:      fake "${SPREADSHEET_ID}" (Products tab)\n`);

const { google } = await import("googleapis");
google.options({ fetchImplementation: fakeGoogleFetch });

const { default: Store } = await import("../models/Store.js");
const { default: Product } = await import("../models/Product.js");
const { default: Category } = await import("../models/Category.js");
const {
  importProductsFromSheet,
  hashSheetRow,
} = await import("../services/sheetSync.js");
const { invalidateProductsCache } = await import("../services/googleSheetsServices.js");

await mongoose.connect(DB_URI, { serverSelectionTimeoutMS: 5000 });
await mongoose.connection.dropDatabase();

try {
  const category = await Category.create({ name: "Electronics", slug: "electronics" });

  const sellerId = new mongoose.Types.ObjectId();
  const store = await Store.create({
    seller: sellerId,
    name: "Sheet Test Store",
    slug: "sheet-test-store",
    googleSheet: { spreadsheetId: SPREADSHEET_ID },
  });
  const seller = { _id: sellerId };

  // 1 — a row typed into the sheet becomes a product
  sheet.rows.push(rowValues());
  let outcome = await importProductsFromSheet({ seller, store });

  check("new sheet row is imported", outcome.imported.length === 1, JSON.stringify(outcome.errors));
  check("no row errored", outcome.errors.length === 0, JSON.stringify(outcome.errors));

  let product = await Product.findOne({ name: "Sheet Imported Lamp" });
  check("product exists in MongoDB", Boolean(product));
  check(
    "fields came from the sheet",
    product && product.price === 1499 && product.stock === 7 && product.status === "active",
    product ? `price=${product.price} stock=${product.stock} status=${product.status}` : ""
  );
  check(
    "product belongs to the store and seller",
    product &&
      String(product.store) === String(store._id) &&
      String(product.seller) === String(sellerId),
  );
  check("category resolved by name", product && String(product.category) === String(category._id));
  check("tags split from the cell", product && product.tags.join("|") === "lamp|lighting");
  check("productId written to column A", cell(2, "productId") === String(product._id), String(cell(2, "productId")));
  check("sellerId stamped into column B", cell(2, "sellerId") === String(sellerId));
  check("row hash baseline stored", Boolean(product.sheetSync?.rowHash));

  // 2 — the same row imported twice must not duplicate the product
  outcome = await importProductsFromSheet({ seller, store });
  const countAfterSecondRun = await Product.countDocuments({ name: "Sheet Imported Lamp" });
  check("second run imports nothing", outcome.imported.length === 0);
  check("second run creates no duplicate", countAfterSecondRun === 1, `products=${countAfterSecondRun}`);
  check(
    "second run reports the row as unchanged",
    outcome.skipped.some((entry) => entry.reason === "No changes"),
    JSON.stringify(outcome.skipped)
  );

  // 3 — a seller edit in the sheet wins over MongoDB (Phase 8: only the sheet moved)
  sheet.rows[1][PRODUCT_HEADERS.indexOf("price")] = 1299;
  sheet.rows[1][PRODUCT_HEADERS.indexOf("stock")] = 9;
  invalidateProductsCache(SPREADSHEET_ID);

  outcome = await importProductsFromSheet({ seller, store });
  product = await Product.findById(product._id);
  check("sheet price edit is imported", product.price === 1299, `price=${product.price}`);
  check("sheet stock edit is imported", product.stock === 9, `stock=${product.stock}`);
  check("edit counted as an update", outcome.updated.length === 1);

  // 4 — a purchase moves stock in MongoDB; the stale sheet row must lose
  const staleSheetHash = hashSheetRow(sheet.rows[1]);
  sheet.rows[1][PRODUCT_HEADERS.indexOf("stock")] = 9; // still what the seller last saw
  await Product.updateOne({ _id: product._id }, { $set: { stock: 4, "sheetSync.rowHash": staleSheetHash } });
  invalidateProductsCache(SPREADSHEET_ID);

  outcome = await importProductsFromSheet({ seller, store });
  product = await Product.findById(product._id);
  check("purchase survives the stale sheet row", product.stock === 4, `stock=${product.stock}`);
  check(
    "stale row is reported as MongoDB winning",
    outcome.skipped.some((entry) => /MongoDB wins/.test(entry.reason || "")),
    JSON.stringify(outcome.skipped)
  );
  check("sheet row corrected back to MongoDB stock", Number(cell(2, "stock")) === 4, `sheet=${cell(2, "stock")}`);

  // 5 — an unknown category is reported, never created
  sheet.rows.push(rowValues({ productName: "Unknown Category Thing", category: "No Such Category" }));
  invalidateProductsCache(SPREADSHEET_ID);

  outcome = await importProductsFromSheet({ seller, store });
  check(
    "unknown category row is rejected",
    outcome.errors.some((entry) => /Invalid category/.test(entry.reason)),
    JSON.stringify(outcome.errors)
  );
  check(
    "rejected row creates no product",
    (await Product.countDocuments({ name: "Unknown Category Thing" })) === 0
  );

  check(
    "every Google call went through the fake transport",
    calls.length > 0 && calls.every((entry) => entry.path.startsWith("/v4/spreadsheets/")),
    `${calls.length} calls`
  );
} finally {
  await mongoose.connection.dropDatabase().catch(() => {});
  await mongoose.disconnect();
  fs.rmSync(tempDir, { recursive: true, force: true });
}

const failed = results.filter((result) => !result.ok);
console.log(`\n${results.length - failed.length}/${results.length} checks passed`);

if (failed.length) {
  console.error(`Failed: ${failed.map((result) => result.name).join(", ")}`);
  process.exit(1);
}
