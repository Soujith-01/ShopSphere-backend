import { google } from "googleapis";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import mongoose from "mongoose";
import Category from "../models/Category.js";
import GoogleOAuthToken from "../models/GoogleOAuthToken.js";
import { generateSlug } from "../utils/helpers.js";
import { CATEGORY_HEADERS, ORDER_HEADERS, SHEET_TABS } from "./sheetTabs.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const CREDENTIALS_PATH =
  process.env.GOOGLE_CREDENTIALS_PATH ||
  path.join(__dirname, "../credentials/google-credentials.json");

const TOKEN_PATH =
  process.env.GOOGLE_TOKEN_PATH ||
  path.join(__dirname, "../credentials/token.json");

const SCOPES = [
  "https://www.googleapis.com/auth/spreadsheets",
  "https://www.googleapis.com/auth/drive",
  "https://www.googleapis.com/auth/drive.file",
  "openid",
  "https://www.googleapis.com/auth/userinfo.email",
  "https://www.googleapis.com/auth/userinfo.profile"
];

// ---------------------------------------------------------------------------
// Retry handling
//
// Google answers 429 (quota) and 5xx while it has its own incidents, and those
// clear up on their own. Everything else (401, 403, 404, 400, an expired
// refresh token) is a real problem and is rethrown without retrying.
// ---------------------------------------------------------------------------

const RETRYABLE_STATUSES = new Set([429, 500, 502, 503, 504]);
const RETRYABLE_NETWORK_CODES = new Set([
  "ECONNRESET",
  "ETIMEDOUT",
  "ENOTFOUND",
  "EAI_AGAIN",
  "ECONNREFUSED",
  "EPIPE",
]);

// Retries performed since the current sync cycle started (reported in its log).
let retryCount = 0;

export function getSheetsRetryCount() {
  return retryCount;
}

export function resetSheetsRetryCount() {
  retryCount = 0;
}

const errorMessageOf = (error) =>
  error?.response?.data?.error?.message || error?.message || String(error);

// gaxios puts the HTTP status on response.status; a bare numeric `code` (tests,
// some proxies) counts as well.
function errorStatusOf(error) {
  const status = Number(error?.response?.status ?? error?.code);
  return Number.isInteger(status) ? status : null;
}

function isRetryableNetworkError(error) {
  const code = String(error?.code || error?.cause?.code || "").toUpperCase();
  return RETRYABLE_NETWORK_CODES.has(code);
}

// Classify OAuth/Sheets errors clearly without leaking secrets or tokens.
function toSheetsError(error) {
  if (
    error?.code === "GOOGLE_REAUTH_REQUIRED" ||
    error?.code === "GOOGLE_INVALID_CREDENTIALS" ||
    error?.code === "GOOGLE_INSUFFICIENT_PERMISSIONS"
  ) {
    return error;
  }

  const message = String(errorMessageOf(error));
  const rawError = String(error?.response?.data?.error || "").toLowerCase();

  if (
    message.includes("invalid_grant") ||
    message.includes("No refresh token") ||
    rawError === "invalid_grant"
  ) {
    const wrapped = new Error(
      `Google OAuth token is no longer valid (invalid_grant) — re-authorise at /api/google/auth. ${message}`
    );
    wrapped.code = "GOOGLE_REAUTH_REQUIRED";
    wrapped.cause = error;
    return wrapped;
  }

  if (message.includes("invalid_client") || message.includes("unauthorized_client")) {
    const wrapped = new Error(
      "Google OAuth client credentials are invalid (check GOOGLE_CREDENTIALS_JSON / client_id / client_secret)."
    );
    wrapped.code = "GOOGLE_INVALID_CREDENTIALS";
    wrapped.cause = error;
    return wrapped;
  }

  if (
    errorStatusOf(error) === 403 &&
    (message.includes("insufficientPermissions") ||
      message.includes("ACCESS_TOKEN_SCOPE_INSUFFICIENT") ||
      message.includes("insufficient authentication scopes"))
  ) {
    const wrapped = new Error(
      "Google OAuth token lacks required Google Sheets permissions — re-authorise at /api/google/auth."
    );
    wrapped.code = "GOOGLE_INSUFFICIENT_PERMISSIONS";
    wrapped.cause = error;
    return wrapped;
  }

  return error;
}

/**
 * Run one Google API call, retrying transient HTTP (429/5xx) and network
 * failures with exponential backoff and jitter.
 *
 * @param {() => Promise<any>} fn the API call
 * @param {number} [tries=4] maximum attempts, including the first one
 */
export async function withRetry(fn, tries = 4) {
  const attempts = Math.max(1, Number(tries) || 4);
  let lastError;

  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      return await fn();
    } catch (error) {
      lastError = error;
      const status = errorStatusOf(error);
      const retryable =
        (status !== null && RETRYABLE_STATUSES.has(status)) ||
        isRetryableNetworkError(error);

      if (!retryable || attempt === attempts) {
        throw toSheetsError(error);
      }

      retryCount += 1;
      // 300 ms, 600 ms, 1200 ms … with ±25 % jitter so parallel stores spread out.
      const delay = Math.round(300 * 2 ** (attempt - 1) * (0.75 + Math.random() * 0.5));
      const reason = status !== null ? status : error?.code || "network error";
      console.warn(
        `⚠️ [Google Sheets] Google answered ${reason} — retrying in ${delay} ms (attempt ${attempt + 1}/${attempts})`
      );
      await new Promise((resolve) => setTimeout(resolve, delay));
    }
  }

  throw toSheetsError(lastError);
}

// ---------------------------------------------------------------------------
// Cached state
//
// One OAuth client per process (see getAuthenticatedClient), a short-lived
// Products cache shared by the manual import and the scheduler, and the
// "Orders tab is verified" flag that stops every order from re-checking tabs
// and headers.
// ---------------------------------------------------------------------------

const PRODUCTS_CACHE_TTL_MS = 30 * 1000;
const ORDERS_TAB_TTL_MS = 10 * 60 * 1000;
const TOKEN_REFRESH_BUFFER_MS = 2 * 60 * 1000; // refresh 2 min before expiry
const DEFAULT_ACCOUNT_KEY = "default";

let cachedClient = null;
let cachedCredentials = null;
let inMemoryTokens = null;
let refreshInFlight = null; // mutex so concurrent syncs share one refresh call

const productsCache = new Map(); // spreadsheetId -> { at, rows }
const ordersTabVerified = new Map(); // spreadsheetId -> timestamp

// Drop the Products cache for one spreadsheet — every write to that tab calls
// this so the scheduler never imports a row it has already read.
export function invalidateProductsCache(spreadsheetId) {
  if (spreadsheetId) productsCache.delete(spreadsheetId);
}

/**
 * Merge incoming OAuth tokens into existing ones without ever overwriting a
 * valid refresh_token with undefined, null, or an empty string.
 */
export function mergeOAuthTokens(existing = {}, incoming = {}) {
  const prev = existing && typeof existing === "object" ? existing : {};
  const next = incoming && typeof incoming === "object" ? incoming : {};
  const merged = { ...prev, ...next };

  const incomingRefresh =
    typeof next.refresh_token === "string" ? next.refresh_token.trim() : "";
  const existingRefresh =
    typeof prev.refresh_token === "string" ? prev.refresh_token.trim() : "";

  if (incomingRefresh) {
    merged.refresh_token = incomingRefresh;
  } else if (existingRefresh) {
    merged.refresh_token = existingRefresh;
  } else {
    delete merged.refresh_token;
  }

  return merged;
}

/**
 * Returns true if the access token is missing or within `bufferMs` of expiry.
 */
export function isTokenExpiringSoon(tokens, bufferMs = TOKEN_REFRESH_BUFFER_MS) {
  if (!tokens || !tokens.access_token) return true;
  if (!tokens.expiry_date) return false;
  return Number(tokens.expiry_date) - Date.now() <= bufferMs;
}

function getCredentialsData() {
  if (process.env.GOOGLE_CREDENTIALS_JSON) {
    try {
      return typeof process.env.GOOGLE_CREDENTIALS_JSON === "string"
        ? JSON.parse(process.env.GOOGLE_CREDENTIALS_JSON)
        : process.env.GOOGLE_CREDENTIALS_JSON;
    } catch (err) {
      console.error("⚠️ [Google Sheets] Could not parse GOOGLE_CREDENTIALS_JSON env var:", err.message);
    }
  }

  if (fs.existsSync(CREDENTIALS_PATH)) {
    return JSON.parse(fs.readFileSync(CREDENTIALS_PATH, "utf8"));
  }

  throw new Error(`Google credentials not found. Set GOOGLE_CREDENTIALS_PATH or GOOGLE_CREDENTIALS_JSON (checked ${CREDENTIALS_PATH}).`);
}

function readEnvOrFileToken() {
  if (process.env.GOOGLE_TOKEN_JSON) {
    try {
      return typeof process.env.GOOGLE_TOKEN_JSON === "string"
        ? JSON.parse(process.env.GOOGLE_TOKEN_JSON)
        : process.env.GOOGLE_TOKEN_JSON;
    } catch (err) {
      console.error("⚠️ [Google Sheets] Could not parse GOOGLE_TOKEN_JSON env var:", err.message);
    }
  }

  if (fs.existsSync(TOKEN_PATH)) {
    try {
      return JSON.parse(fs.readFileSync(TOKEN_PATH, "utf8"));
    } catch (err) {
      console.warn("⚠️ [Google Sheets] Could not read token file:", err.message);
    }
  }

  return null;
}

function dbReady() {
  return mongoose.connection.readyState === 1;
}

function docToTokenShape(doc) {
  if (!doc) return null;
  const out = {};
  if (doc.accessToken) out.access_token = doc.accessToken;
  if (doc.refreshToken) out.refresh_token = doc.refreshToken;
  if (doc.scope) out.scope = doc.scope;
  if (doc.tokenType) out.token_type = doc.tokenType;
  if (doc.expiryDate) out.expiry_date = doc.expiryDate;
  return Object.keys(out).length > 0 ? out : null;
}

async function loadStoredToken(accountKey = DEFAULT_ACCOUNT_KEY) {
  // 1. In-memory cache (already loaded/refreshed in this process)
  if (inMemoryTokens) return inMemoryTokens;

  // 2. Persistent MongoDB storage (survives Render restarts & redeploys)
  if (dbReady()) {
    try {
      const doc = await GoogleOAuthToken.findOne({ accountKey }).lean();
      if (doc) {
        if (doc.status === "reauth_required" && !doc.refreshToken) {
          const err = new Error(doc.lastError || "Google OAuth re-authentication required.");
          err.code = "GOOGLE_REAUTH_REQUIRED";
          throw err;
        }
        const fromDb = docToTokenShape(doc);
        if (fromDb) {
          inMemoryTokens = fromDb;
          return fromDb;
        }
      }
    } catch (err) {
      if (err?.code === "GOOGLE_REAUTH_REQUIRED") throw err;
      console.warn("[Google Sheets] Failed to read OAuth token from MongoDB:", err.message);
    }
  }

  // 3. Fallback to GOOGLE_TOKEN_JSON or local file, and migrate to MongoDB
  const fallback = readEnvOrFileToken();
  if (fallback) {
    inMemoryTokens = fallback;
    if (dbReady()) {
      await persistTokensToStore(fallback, { status: "connected", lastError: "" });
    }
  }
  return fallback;
}

async function persistTokensToStore(
  tokens,
  { status = "connected", lastError = "", lastRefreshedAt = null, accountKey = DEFAULT_ACCOUNT_KEY } = {}
) {
  const merged = mergeOAuthTokens(inMemoryTokens || cachedCredentials || {}, tokens);
  inMemoryTokens = merged;
  cachedCredentials = merged;

  if (dbReady()) {
    try {
      const update = {
        accessToken: merged.access_token || "",
        scope: merged.scope || "",
        tokenType: merged.token_type || "Bearer",
        expiryDate: merged.expiry_date ?? null,
        status,
        lastError,
      };
      if (merged.refresh_token) {
        update.refreshToken = merged.refresh_token;
      }
      if (lastRefreshedAt) {
        update.lastRefreshedAt = lastRefreshedAt;
      }
      await GoogleOAuthToken.findOneAndUpdate(
        { accountKey },
        { $set: update },
        { upsert: true, new: true }
      );
    } catch (err) {
      console.warn("[Google Sheets] Failed to persist OAuth token to MongoDB:", err.message);
    }
  }

  // Best-effort file write for local dev (never throws on ephemeral disks)
  if (!process.env.GOOGLE_TOKEN_JSON) {
    writeTokenFile(merged);
  }

  return merged;
}

async function markAuthStatusInDb(status, lastError = "", accountKey = DEFAULT_ACCOUNT_KEY) {
  if (!dbReady()) return;
  try {
    await GoogleOAuthToken.findOneAndUpdate(
      { accountKey },
      { $set: { status, lastError } },
      { upsert: true }
    );
  } catch (err) {
    console.warn("[Google Sheets] Failed to update OAuth status in MongoDB:", err.message);
  }
}

function getOAuth2Client(customRedirectUri = null) {
  const credentials = getCredentialsData();

  const { client_secret, client_id, redirect_uris } =
    credentials.web || credentials.installed;

  const redirectUri =
    customRedirectUri ||
    process.env.GOOGLE_REDIRECT_URI ||
    (process.env.BACKEND_URL ? `${process.env.BACKEND_URL.replace(/\/$/, "")}/api/google/callback` : null) ||
    (process.env.RENDER_EXTERNAL_URL ? `${process.env.RENDER_EXTERNAL_URL.replace(/\/$/, "")}/api/google/callback` : null) ||
    redirect_uris[0];

  return new google.auth.OAuth2(
    client_id,
    client_secret,
    redirectUri
  );
}

export async function getAuthorizationUrl(customRedirectUri = null, { forceConsent = false } = {}) {
  const oauth2Client = getOAuth2Client(customRedirectUri);

  let needsConsent = forceConsent;
  if (!needsConsent) {
    try {
      const existing = await loadStoredToken();
      if (!existing?.refresh_token) needsConsent = true;
    } catch {
      needsConsent = true;
    }
  }

  const params = {
    access_type: "offline",
    include_granted_scopes: true,
    scope: SCOPES,
  };
  if (needsConsent) {
    params.prompt = "consent";
  }

  return oauth2Client.generateAuthUrl(params);
}

export async function saveToken(code, customRedirectUri = null) {
  const oauth2Client = getOAuth2Client(customRedirectUri);

  const { tokens } = await withRetry(() => oauth2Client.getToken(code));

  // Preserve an existing refresh_token if Google omitted one on re-auth
  let existing = null;
  try {
    existing = await loadStoredToken();
  } catch {
    existing = null;
  }

  const merged = mergeOAuthTokens(existing || {}, tokens);
  oauth2Client.setCredentials(merged);

  resetAuthClientCache();
  await persistTokensToStore(merged, {
    status: "connected",
    lastError: "",
    lastRefreshedAt: new Date(),
  });

  return merged;
}

// Writing must never throw: on a read-only or ephemeral filesystem the token
// simply stays in memory / MongoDB.
function writeTokenFile(tokens) {
  try {
    const tokenDir = path.dirname(TOKEN_PATH);
    if (!fs.existsSync(tokenDir)) fs.mkdirSync(tokenDir, { recursive: true });
    fs.accessSync(tokenDir, fs.constants.W_OK);
    fs.writeFileSync(TOKEN_PATH, JSON.stringify(tokens, null, 2));
    return true;
  } catch {
    return false;
  }
}

// Google hands out a new access token when the current one expires.
// Never overwrite an existing refresh_token with undefined/null.
function persistRefreshedTokens(client, tokens) {
  const merged = mergeOAuthTokens(client.credentials, tokens);
  client.credentials = merged;
  persistTokensToStore(merged, {
    status: "connected",
    lastError: "",
    lastRefreshedAt: new Date(),
  }).catch(() => {});
}

// Drop the cached client so the next call re-reads the stored token.
export function resetAuthClientCache() {
  cachedClient = null;
  cachedCredentials = null;
  inMemoryTokens = null;
  refreshInFlight = null;
}

/**
 * Refresh the OAuth access token under a single-flight lock so concurrent
 * multi-store syncs never issue duplicate refresh requests.
 */
export async function refreshAccessTokenWithLock(oauth2Client, deps = {}) {
  if (refreshInFlight) return refreshInFlight;

  const persistFn = deps.persistFn || persistTokensToStore;
  const markStatusFn = deps.markStatusFn || markAuthStatusInDb;

  refreshInFlight = (async () => {
    const current = oauth2Client.credentials || {};
    if (!current.refresh_token) {
      const err = new Error(
        "Google OAuth refresh token is missing — re-authorise at /api/google/auth."
      );
      err.code = "GOOGLE_REAUTH_REQUIRED";
      await markStatusFn("reauth_required", err.message);
      throw err;
    }

    try {
      const response = await withRetry(() => oauth2Client.refreshAccessToken(), 3);
      const refreshed = response?.credentials || {};
      const merged = mergeOAuthTokens(current, refreshed);
      oauth2Client.setCredentials(merged);
      await persistFn(merged, {
        status: "connected",
        lastError: "",
        lastRefreshedAt: new Date(),
      });
      return merged;
    } catch (err) {
      const classified = toSheetsError(err);
      if (classified.code === "GOOGLE_REAUTH_REQUIRED") {
        await markStatusFn("reauth_required", classified.message);
      } else if (classified.code === "GOOGLE_INVALID_CREDENTIALS") {
        await markStatusFn("error", classified.message);
      }
      throw classified;
    }
  })().finally(() => {
    refreshInFlight = null;
  });

  return refreshInFlight;
}

/**
 * Return safe Google Sheets OAuth connection status (never exposes secrets/tokens).
 */
export async function getSheetsAuthStatus(accountKey = DEFAULT_ACCOUNT_KEY) {
  if (dbReady()) {
    const doc = await GoogleOAuthToken.findOne({ accountKey }).lean();
    if (doc) {
      return {
        connected: doc.status === "connected" && Boolean(doc.refreshToken || doc.accessToken),
        status: doc.status,
        hasRefreshToken: Boolean(doc.refreshToken),
        expiryDate: doc.expiryDate || null,
        lastRefreshedAt: doc.lastRefreshedAt || null,
        lastError: doc.lastError || "",
      };
    }
  }

  const fallback = inMemoryTokens || readEnvOrFileToken();
  return {
    connected: Boolean(fallback?.refresh_token || fallback?.access_token),
    status: fallback ? "connected" : "reauth_required",
    hasRefreshToken: Boolean(fallback?.refresh_token),
    expiryDate: fallback?.expiry_date || null,
    lastRefreshedAt: null,
    lastError: fallback ? "" : "Google OAuth authorization required.",
  };
}

async function getAuthenticatedClient() {
  if (!cachedClient || !cachedCredentials) {
    const oauth2Client = getOAuth2Client();
    const token = await loadStoredToken();
    if (!token) {
      const error = new Error("Google OAuth authorization required.");
      error.code = "GOOGLE_REAUTH_REQUIRED";
      throw error;
    }

    oauth2Client.setCredentials(token);
    cachedCredentials = token;

    // Attached once per client: auto-refreshed tokens are merged safely and persisted.
    oauth2Client.on("tokens", (tokens) => persistRefreshedTokens(oauth2Client, tokens));

    cachedClient = oauth2Client;
  }

  // Proactively refresh if access_token is missing or expiring soon (single-flight locked).
  if (isTokenExpiringSoon(cachedClient.credentials)) {
    await refreshAccessTokenWithLock(cachedClient);
  }

  return cachedClient;
}

// ---------------------------------------------------------------------------
// Generic tab helpers
//
// A seller's spreadsheet holds several tabs (Products, Orders, Inventory) that
// are all mirrors of MongoDB. These helpers are tab-agnostic so every sync
// (services/sheetSync.js, sheetOrders.js, sheetInventory.js) shares them.
// ---------------------------------------------------------------------------

// 1 → "A", 27 → "AA" — headers are written as a range, not a single cell.
function columnLetter(index) {
  let letter = "";
  let remaining = index;

  while (remaining > 0) {
    const remainder = (remaining - 1) % 26;
    letter = String.fromCharCode(65 + remainder) + letter;
    remaining = Math.floor((remaining - 1) / 26);
  }

  return letter;
}

// Every tab of a spreadsheet, with the numeric id (`gid`) that deep-links to it:
//   [{ title: "Orders", gid: 123456789 }, …]
// Pass an existing client to avoid authenticating twice in one call chain.
export async function getSheetTabs(spreadsheetId, client = null) {
  // Reuse the caller's Sheets client when it has one — a cycle should
  // authenticate once, not once per helper.
  const sheets =
    client || google.sheets({ version: "v4", auth: await getAuthenticatedClient() });

  const response = await withRetry(() =>
    sheets.spreadsheets.get({
      spreadsheetId,
      fields: "sheets.properties.title,sheets.properties.sheetId",
    })
  );

  return (response.data.sheets || [])
    .map((sheet) => ({ title: sheet.properties?.title, gid: sheet.properties?.sheetId }))
    .filter((tab) => tab.title);
}

// Titles only, e.g. ["Products", "Orders"] — used to check whether a tab exists.
export async function getSheetTitles(spreadsheetId, client = null) {
  const tabs = await getSheetTabs(spreadsheetId, client);
  return tabs.map((tab) => tab.title);
}

/**
 * Make sure a tab exists and carries its header row.
 *
 * @param {string} spreadsheetId
 * @param {string} title tab name from services/sheetTabs.js
 * @param {string[]} headers header row to (re)write
 * @param {object} [options]
 * @param {boolean} [options.create=true] when false the tab is never created —
 *   used for optional tabs (Inventory) so a store that never opted in is left
 *   completely untouched.
 * @returns {Promise<{exists: boolean, created: boolean}>}
 */
export async function ensureSheetTab(spreadsheetId, title, headers = [], options = {}) {
  const { create = true } = options;

  const auth = await getAuthenticatedClient();

  const sheets = google.sheets({ version: "v4", auth });

  const titles = await getSheetTitles(spreadsheetId, sheets);
  const existed = titles.includes(title);

  if (!existed) {
    if (!create) return { exists: false, created: false };

    await withRetry(() =>
      sheets.spreadsheets.batchUpdate({
        spreadsheetId,
        requestBody: {
          requests: [{ addSheet: { properties: { title } } }],
        },
      })
    );
  }

  if (headers.length) {
    await withRetry(() =>
      sheets.spreadsheets.values.update({
        spreadsheetId,
        range: `${title}!A1:${columnLetter(headers.length)}1`,
        valueInputOption: "RAW",
        requestBody: { values: [headers] },
      })
    );
  }

  return { exists: true, created: !existed };
}

// Raw values of a range, e.g. getSheetValues(id, "Orders!A:K").
export async function getSheetValues(spreadsheetId, range) {
  const auth = await getAuthenticatedClient();

  const sheets = google.sheets({ version: "v4", auth });

  const response = await withRetry(() =>
    sheets.spreadsheets.values.get({
      spreadsheetId,
      range,
    })
  );

  return response.data.values || [];
}

// Append rows under the last row of a tab.
export async function appendSheetValues(spreadsheetId, range, values) {
  if (!values || values.length === 0) return null;

  const auth = await getAuthenticatedClient();

  const sheets = google.sheets({ version: "v4", auth });

  const response = await withRetry(() =>
    sheets.spreadsheets.values.append({
      spreadsheetId,
      range,
      valueInputOption: "USER_ENTERED",
      insertDataOption: "INSERT_ROWS",
      requestBody: { values },
    })
  );

  return response.data;
}

// Overwrite a range with the given rows.
export async function updateSheetValues(spreadsheetId, range, values) {
  const auth = await getAuthenticatedClient();

  const sheets = google.sheets({ version: "v4", auth });

  const response = await withRetry(() =>
    sheets.spreadsheets.values.update({
      spreadsheetId,
      range,
      valueInputOption: "USER_ENTERED",
      requestBody: { values },
    })
  );

  return response.data;
}

// Overwrite a single row of a tab (used to update an order the app already wrote).
export async function updateSheetRow(spreadsheetId, sheetTitle, rowNumber, values) {
  return updateSheetValues(spreadsheetId, `${sheetTitle}!A${rowNumber}`, [values]);
}

// Empty a range without deleting its rows (keeps the tab's formatting intact).
export async function clearSheetValues(spreadsheetId, range) {
  const auth = await getAuthenticatedClient();

  const sheets = google.sheets({ version: "v4", auth });

  const response = await withRetry(() =>
    sheets.spreadsheets.values.clear({
      spreadsheetId,
      range,
    })
  );

  return response.data;
}

// ---------------------------------------------------------------------------
// Orders tab
//
// One seller spreadsheet, one tab per concern: Products (two-way product sync)
// and Orders (this section — an append/update mirror of the seller's order
// items). Row building and the seller/store → spreadsheet decision live in
// services/sheetOrders.js; these functions only talk to Sheets.
// ---------------------------------------------------------------------------

const ORDERS_LAST_COLUMN = columnLetter(ORDER_HEADERS.length);

const ORDERS_RANGE = `${SHEET_TABS.orders}!A:${ORDERS_LAST_COLUMN}`;
const ORDERS_HEADER_RANGE = `${SHEET_TABS.orders}!A1:${ORDERS_LAST_COLUMN}1`;
const ORDERS_BODY_RANGE = `${SHEET_TABS.orders}!A2:${ORDERS_LAST_COLUMN}`;

// Map a row object to the tab's column order, filling missing values with "".
const rowToValues = (row) =>
  ORDER_HEADERS.map((header) => {
    const value = row?.[header];
    return value === undefined || value === null ? "" : value;
  });

/**
 * Make sure the Orders tab exists with the expected headers. Never creates a
 * second spreadsheet and never duplicates an existing tab.
 *
 * A tab written by an older schema (different headers) is reset: its body is
 * cleared and the header row rewritten, because rows that no longer line up
 * with the headers cannot be interpreted. The caller repopulates from MongoDB
 * (`POST /api/seller/sheets/sync`).
 *
 * @returns {Promise<{exists: boolean, created: boolean, reset: boolean}>}
 */
export async function createOrdersSheet(spreadsheetId) {
  // Orders used to re-list the tabs and re-read the header row on every single
  // order. Ten minutes of trust per spreadsheet removes both round-trips.
  const verifiedAt = ordersTabVerified.get(spreadsheetId);
  if (verifiedAt && Date.now() - verifiedAt < ORDERS_TAB_TTL_MS) {
    return { exists: true, created: false, reset: false, cached: true };
  }

  const exists = (await getSheetTitles(spreadsheetId)).includes(SHEET_TABS.orders);

  if (!exists) {
    await ensureSheetTab(spreadsheetId, SHEET_TABS.orders, ORDER_HEADERS);
    ordersTabVerified.set(spreadsheetId, Date.now());
    return { exists: true, created: true, reset: false };
  }

  const headerRow = await getSheetValues(spreadsheetId, ORDERS_HEADER_RANGE);
  const current = (headerRow[0] || []).map((value) => String(value).trim());
  const matches =
    current.length === ORDER_HEADERS.length &&
    ORDER_HEADERS.every((header, index) => current[index] === header);

  if (matches) {
    ordersTabVerified.set(spreadsheetId, Date.now());
    return { exists: true, created: false, reset: false };
  }

  // Never clear rows on a read that cannot be trusted. An empty header row is
  // either a brand-new tab or a failed/truncated read, and a row that starts
  // with orderId but is shorter than the schema is a partial read of this tab.
  const nonEmpty = current.some((value) => value);
  const looksPartial = nonEmpty && current[0] === ORDER_HEADERS[0];

  if (!nonEmpty || looksPartial) {
    console.warn(
      `⚠️ [Google Sheets] Orders header on ${spreadsheetId} looks ${nonEmpty ? "partial" : "empty"} (${current.length} cell(s)) — leaving the tab untouched instead of clearing it`
    );
    return { exists: true, created: false, reset: false, skipped: true };
  }

  console.warn(
    `⚠️ [Google Sheets] Orders tab on ${spreadsheetId} had ${current.length} column(s) — rewriting it to the current ${ORDER_HEADERS.length}-column schema`
  );

  await clearSheetValues(spreadsheetId, ORDERS_BODY_RANGE);
  await updateSheetValues(spreadsheetId, ORDERS_HEADER_RANGE, [ORDER_HEADERS]);
  ordersTabVerified.set(spreadsheetId, Date.now());

  return { exists: true, created: false, reset: true };
}

// Read every row of the Orders tab as header-keyed objects (plus `sheetRow`).
export async function getOrdersFromSheet(spreadsheetId) {
  const rows = await getSheetValues(spreadsheetId, ORDERS_RANGE);
  if (rows.length <= 1) return [];

  const headers = rows[0];

  return rows.slice(1).map((row, index) => {
    const order = {};
    headers.forEach((header, i) => {
      order[header] = row[i] ?? "";
    });

    // Real Google Sheets row number (header is row 1).
    order.sheetRow = index + 2;
    return order;
  });
}

/**
 * Find one order item's row. Identity is orderId + productId + variantId, so
 * two variants of the same product in one order stay separate rows while a
 * repeated sync of the same item updates instead of appending.
 *
 * @returns {Promise<object|null>} the row object (with `sheetRow`) or null
 */
export async function findOrderRowInSheet(orderId, productId, variantId, spreadsheetId) {
  const rows = await getOrdersFromSheet(spreadsheetId);
  const key = [orderId, productId, variantId || ""].join("::");

  return (
    rows.find(
      (row) => [row.orderId, row.productId, row.variantId || ""].join("::") === key
    ) || null
  );
}

/**
 * Append new order-item rows (header-keyed objects). Creates the tab and its
 * headers first, so the very first order on a fresh spreadsheet works.
 */
export async function addOrderToSheet(rows, spreadsheetId) {
  const list = (rows || []).filter(Boolean);
  if (list.length === 0) return null;

  await createOrdersSheet(spreadsheetId);

  return appendSheetValues(spreadsheetId, ORDERS_RANGE, list.map(rowToValues));
}

/** Rewrite one existing row in place (status change, cancellation, refund). */
export async function updateOrderInSheet(rowNumber, row, spreadsheetId) {
  return updateSheetValues(
    spreadsheetId,
    `${SHEET_TABS.orders}!A${rowNumber}:${ORDERS_LAST_COLUMN}${rowNumber}`,
    [rowToValues(row)]
  );
}

/**
 * Token-only health check: refresh the access token once without touching a
 * spreadsheet. Used by /api/admin/sheets/health when there is no fallback
 * spreadsheet configured to probe.
 */
export async function verifyGoogleToken() {
  const auth = await getAuthenticatedClient();
  const response = await withRetry(() => auth.getAccessToken());

  if (!response?.token) throw new Error("Google did not return an access token");
  return true;
}

export async function testSheetsConnection() {
  const auth = await getAuthenticatedClient();

  const sheets = google.sheets({
    version: "v4",
    auth
  });

  const response = await withRetry(() =>
    sheets.spreadsheets.get({
      spreadsheetId: process.env.GOOGLE_SPREADSHEET_ID,
    })
  );

  return response.data.properties.title;
}

function escapeRegex(string) {
  return string.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Resolve a category ObjectId, document, or string to its display categoryName.
 * Ensures the Google Sheet always receives the human-readable category name.
 */
export async function resolveCategoryName(categoryRef) {
  if (!categoryRef) return "";

  if (typeof categoryRef === "object") {
    if (categoryRef.name) return String(categoryRef.name).trim();
    if (categoryRef._id) categoryRef = categoryRef._id;
  }

  const value = String(categoryRef).trim();
  if (!value) return "";

  if (mongoose.connection.readyState === 1) {
    if (mongoose.isValidObjectId(value)) {
      const cat = await Category.findById(value).select("name").lean();
      if (cat?.name) return cat.name;
    }

    const catByNameOrSlug = await Category.findOne({
      $or: [
        { name: new RegExp(`^${escapeRegex(value)}$`, "i") },
        { slug: generateSlug(value) },
      ],
    }).select("name").lean();

    if (catByNameOrSlug?.name) return catByNameOrSlug.name;
  }

  return value;
}

export async function addProductToSheet(product, customSpreadsheetId) {
  const auth = await getAuthenticatedClient();

  const sheets = google.sheets({
    version: "v4",
    auth
  });

  const spreadsheetId = customSpreadsheetId || product.spreadsheetId || process.env.GOOGLE_SPREADSHEET_ID;

  const categoryName = await resolveCategoryName(product.category || product.categoryName);

  const values = [[
    product.productId || "",
    product.sellerId || "",
    product.productName || "",
    product.description || "",
    product.price ?? "",
    product.stock ?? 0,
    product.discountType || "None",
    product.discountValue ?? 0,
    categoryName || "",
    Array.isArray(product.tags)
      ? product.tags.join(", ")
      : product.tags || "",
    Array.isArray(product.imageUrls)
      ? product.imageUrls.join(", ")
      : product.imageUrls || "",
    product.weight ?? "",
    product.shippingCost ?? "",
    product.freeShipping ? "true" : "false",
    product.hasVariants ? "true" : "false",
    typeof product.variants === "object"
      ? JSON.stringify(product.variants)
      : product.variants || "",
    product.status || "Available",
    product.createdAt || new Date().toISOString(),
    product.updatedAt || new Date().toISOString()
  ]];

  const response = await withRetry(() =>
    sheets.spreadsheets.values.append({
      spreadsheetId,
      range: "Products!A:S",
      valueInputOption: "USER_ENTERED",
      insertDataOption: "INSERT_ROWS",
      requestBody: {
        values,
      },
    })
  );

  invalidateProductsCache(spreadsheetId);

  return response.data;
}


/**
 * Rewrite one product's row.
 *
 * @param {object} product
 * @param {string} [customSpreadsheetId]
 * @param {number|null} [knownRow] row number a caller already read. When given,
 *   column A is re-read once to confirm the row still belongs to this product
 *   before writing — a seller inserting or sorting rows mid-cycle would
 *   otherwise shift another product's data under us. A mismatch falls back to
 *   the full scan.
 */
export async function updateProductInSheet(product, customSpreadsheetId, knownRow = null) {
  const auth = await getAuthenticatedClient();

  const sheets = google.sheets({
    version: "v4",
    auth,
  });

  const spreadsheetId = customSpreadsheetId || product.spreadsheetId || process.env.GOOGLE_SPREADSHEET_ID;

  const productId = product._id?.toString() || product.productId?.toString();

  let rowIndex = -1;

  if (knownRow) {
    const check = await withRetry(() =>
      sheets.spreadsheets.values.get({
        spreadsheetId,
        range: `Products!A${knownRow}`,
      })
    );
    const currentId = String(check.data.values?.[0]?.[0] ?? "").trim();
    if (currentId === String(productId).trim()) rowIndex = knownRow - 1;
  }

  // No known row, or the row moved: scan the tab once.
  if (rowIndex === -1) {
    const response = await withRetry(() =>
      sheets.spreadsheets.values.get({
        spreadsheetId,
        range: "Products!A:S",
      })
    );

    const rows = response.data.values || [];

    rowIndex = rows.findIndex(
      (row, index) =>
        index > 0 && row[0] === productId
    );
  }

  if (rowIndex === -1) {
    throw new Error(
      `Product ${productId} not found in Google Sheets`
    );
  }

  // The `variants` column carries the real variants (per-variant stock) when the
  // caller supplies them. Older callers only pass the option templates, so fall
  // back to those rather than blanking the column.
  const variantsValue = product.variants ?? product.variantOptions ?? "";

  const categoryName = await resolveCategoryName(product.category || product.categoryName);

  const values = [[
    productId,
    product.seller?.toString() || product.sellerId || "",
    product.name || product.productName || "",
    product.description || "",
    product.price ?? "",
    product.stock ?? 0,

    product.discount?.type || "None",
    product.discount?.value ?? 0,

    categoryName || "",
    
    Array.isArray(product.tags)
      ? product.tags.join(", ")
      : "",

    Array.isArray(product.images)
      ? product.images.map(image => image.url).join(", ")
      : "",

    product.shipping?.weight ?? 0,
    product.shipping?.shippingCost ?? 0,
    product.shipping?.freeShipping ? "true" : "false",

    (product.hasVariants ?? Boolean(variantsValue && variantsValue.length)) ? "true" : "false",

    variantsValue ? JSON.stringify(variantsValue) : "",

    product.status || "",

    product.createdAt
      ? new Date(product.createdAt).toISOString()
      : "",

    product.updatedAt
      ? new Date(product.updatedAt).toISOString()
      : "",
  ]];

  await withRetry(() =>
    sheets.spreadsheets.values.update({
      spreadsheetId,

      range: `Products!A${rowIndex + 1}:S${rowIndex + 1}`,

      valueInputOption: "USER_ENTERED",

      requestBody: {
        values,
      },
    })
  );

  invalidateProductsCache(spreadsheetId);

  return {
    row: rowIndex + 1,
    productId,
    // The row exactly as written — sheetSync hashes it as the synced baseline.
    values: values[0],
  };
}

//get the latest product from sheet
export async function getProductsFromSheet(customSpreadsheetId) {
  const auth = await getAuthenticatedClient();

  const sheets = google.sheets({
    version: "v4",
    auth,
  });

  const spreadsheetId = customSpreadsheetId || process.env.GOOGLE_SPREADSHEET_ID;

  // A manual import right after a scheduler tick (or the other way round) must
  // not read the same tab twice. Every write to Products invalidates this.
  const cached = productsCache.get(spreadsheetId);
  if (cached && Date.now() - cached.at < PRODUCTS_CACHE_TTL_MS) {
    return cached.rows.map((row) => ({ ...row }));
  }

  const response = await withRetry(() =>
    sheets.spreadsheets.values.get({
      spreadsheetId,
      range: "Products!A:S",
    })
  );

  const rows = response.data.values || [];

  if (rows.length <= 1) {
    productsCache.set(spreadsheetId, { at: Date.now(), rows: [] });
    return [];
  }

  const headers = rows[0];

  const products = rows.slice(1).map((row, index) => {
    const product = {};

    headers.forEach((header, i) => {
      product[header] = row[i] ?? "";
    });

    // Actual Google Sheets row number
    product.sheetRow = index + 2;

    return product;
  });

  productsCache.set(spreadsheetId, { at: Date.now(), rows: products });

  return products.map((row) => ({ ...row }));
}


// Re-read the identifying cell of a row found earlier in a cycle. Rows shift
// when a seller sorts or inserts while a sync is running, so a write is only
// safe while that cell still holds what the caller read.
async function rowStillHolds(sheets, spreadsheetId, range, expected) {
  const response = await withRetry(() =>
    sheets.spreadsheets.values.get({ spreadsheetId, range })
  );

  const actual = String(response.data.values?.[0]?.[0] ?? "").trim();
  return { ok: actual === String(expected ?? "").trim(), actual };
}

//update the created product in googl sheets
// `expected.currentId` is column A as the caller read it ("" for a new row).
export async function updateProductIdInSheet(
  sheetRow,
  productId,
  customSpreadsheetId,
  expected = {}
) {
  const auth = await getAuthenticatedClient();

  const sheets = google.sheets({
    version: "v4",
    auth,
  });

  const spreadsheetId = customSpreadsheetId || process.env.GOOGLE_SPREADSHEET_ID;

  const expectedId = String(expected.currentId ?? "").trim();
  const check = await rowStillHolds(sheets, spreadsheetId, `Products!A${sheetRow}`, expectedId);

  if (!check.ok) {
    console.warn(
      `⚠️ [Google Sheets] Skipped id write on row ${sheetRow}: column A now holds "${check.actual}", not "${expectedId}" — the next cycle will handle it`
    );
    return null;
  }

  await withRetry(() =>
    sheets.spreadsheets.values.update({
      spreadsheetId,
      range: `Products!A${sheetRow}`,
      valueInputOption: "USER_ENTERED",
      requestBody: {
        values: [[productId]],
      },
    })
  );

  invalidateProductsCache(spreadsheetId);

  return {
    row: sheetRow,
    productId,
  };
}

/**
 * Stamp the seller id (column B) onto many rows in a single batch — one
 * batchGet verifies every row against column A first, so a row that moved is
 * skipped and left to the next cycle instead of being written blind.
 *
 * @param {Array<{row: number, sellerId: string, productId?: string}>} stamps
 * @returns {Promise<{updated: number[], skipped: object[]}>}
 */
export async function updateSellerIdsInSheet(stamps, customSpreadsheetId) {
  const list = (stamps || []).filter((stamp) => stamp && stamp.row);
  if (list.length === 0) return { updated: [], skipped: [] };

  const auth = await getAuthenticatedClient();

  const sheets = google.sheets({
    version: "v4",
    auth,
  });

  const spreadsheetId = customSpreadsheetId || process.env.GOOGLE_SPREADSHEET_ID;

  const before = await withRetry(() =>
    sheets.spreadsheets.values.batchGet({
      spreadsheetId,
      ranges: list.map((stamp) => `Products!A${stamp.row}`),
    })
  );

  const valueRanges = before.data.valueRanges || [];
  const keep = [];
  const skipped = [];

  list.forEach((stamp, index) => {
    const actual = String(valueRanges[index]?.values?.[0]?.[0] ?? "").trim();
    const expected = String(stamp.productId ?? "").trim();

    if (actual === expected) keep.push(stamp);
    else skipped.push({ row: stamp.row, expected, actual });
  });

  if (keep.length === 0) return { updated: [], skipped };

  await withRetry(() =>
    sheets.spreadsheets.values.batchUpdate({
      spreadsheetId,
      requestBody: {
        valueInputOption: "USER_ENTERED",
        data: keep.map((stamp) => ({
          range: `Products!B${stamp.row}`,
          values: [[stamp.sellerId]],
        })),
      },
    })
  );

  invalidateProductsCache(spreadsheetId);

  return { updated: keep.map((stamp) => stamp.row), skipped };
}

//stamp the seller's id onto a row the seller typed into their own sheet
// `expected.productId` is column A as the caller read it ("" for a new row).
export async function updateSellerIdInSheet(
  sheetRow,
  sellerId,
  customSpreadsheetId,
  expected = {}
) {
  const auth = await getAuthenticatedClient();

  const sheets = google.sheets({
    version: "v4",
    auth,
  });

  const spreadsheetId = customSpreadsheetId || process.env.GOOGLE_SPREADSHEET_ID;

  const expectedId = String(expected.productId ?? "").trim();
  const check = await rowStillHolds(sheets, spreadsheetId, `Products!A${sheetRow}`, expectedId);

  if (!check.ok) {
    console.warn(
      `⚠️ [Google Sheets] Skipped seller id write on row ${sheetRow}: column A now holds "${check.actual}", not "${expectedId}" — the next cycle will handle it`
    );
    return null;
  }

  await withRetry(() =>
    sheets.spreadsheets.values.update({
      spreadsheetId,
      range: `Products!B${sheetRow}`,
      valueInputOption: "USER_ENTERED",
      requestBody: {
        values: [[sellerId]],
      },
    })
  );

  invalidateProductsCache(spreadsheetId);

  return {
    row: sheetRow,
    sellerId,
  };
}

//update desc
// `expected.productName` is column C as the caller read it.
export async function updateProductDescriptionInSheet(
  sheetRow,
  description,
  customSpreadsheetId,
  expected = {}
) {
  const auth = await getAuthenticatedClient();

  const sheets = google.sheets({
    version: "v4",
    auth,
  });

  const spreadsheetId = customSpreadsheetId || process.env.GOOGLE_SPREADSHEET_ID;

  if (expected.productName !== undefined) {
    const check = await rowStillHolds(
      sheets,
      spreadsheetId,
      `Products!C${sheetRow}`,
      expected.productName
    );

    if (!check.ok) {
      console.warn(
        `⚠️ [Google Sheets] Skipped description write on row ${sheetRow}: column C now holds "${check.actual}", not "${expected.productName}" — the next cycle will handle it`
      );
      return null;
    }
  }

  await withRetry(() =>
    sheets.spreadsheets.values.update({
      spreadsheetId,
      range: `Products!D${sheetRow}`,
      valueInputOption: "USER_ENTERED",
      requestBody: {
        values: [[description]],
      },
    })
  );

  invalidateProductsCache(spreadsheetId);

  return {
    row: sheetRow,
    description,
  };
}

// Give one specific seller edit access to their own spreadsheet.
// Permission is granted to their account email only — never "anyone with the link"
// — so seller A can never open seller B's sheet.
export async function shareSpreadsheetWithSeller(spreadsheetId, sellerEmail) {
  if (!spreadsheetId || !sellerEmail) return null;

  const auth = await getAuthenticatedClient();

  const drive = google.drive({
    version: "v3",
    auth,
  });

  const response = await withRetry(() =>
    drive.permissions.create({
      fileId: spreadsheetId,
      // Drive refuses to share with an address that has no Google account unless
      // the recipient is notified, and sellers sign up with all kinds of email
      // addresses — so this must stay on. It also tells the seller their sheet is
      // ready. Sharing happens once per store, so this is one email at most.
      sendNotificationEmail: true,
      requestBody: {
        role: "writer",
        type: "user",
        emailAddress: sellerEmail,
      },
    })
  );

  console.log(
    `✅ [Google Sheets] Shared spreadsheet ${spreadsheetId} with ${sellerEmail} (writer)`
  );

  return response.data;
}

// Strip every permission from a store's spreadsheet except the owner's and the
// seller's current email. Used when the seller's account email changed: the new
// address gets access and any old/stale address keeps none.
// Returns the list of revoked recipients so the caller can report them.
export async function revokeSheetAccessExcept(spreadsheetId, keepEmail) {
  if (!spreadsheetId) return [];

  const auth = await getAuthenticatedClient();

  const drive = google.drive({
    version: "v3",
    auth,
  });

  const { data } = await withRetry(() =>
    drive.permissions.list({
      fileId: spreadsheetId,
      fields: "permissions(id,type,role,emailAddress)",
    })
  );

  const keep = String(keepEmail || "").toLowerCase();

  const stale = (data.permissions || []).filter(
    (permission) =>
      permission.role !== "owner" &&
      String(permission.emailAddress || "").toLowerCase() !== keep
  );

  const revoked = [];

  for (const permission of stale) {
    try {
      await withRetry(() =>
        drive.permissions.delete({
          fileId: spreadsheetId,
          permissionId: permission.id,
        })
      );
      revoked.push(permission.emailAddress || permission.type);
    } catch (error) {
      const message = error?.response?.data?.error?.message || error.message;
      console.error(
        `⚠️ [Google Sheets] Could not revoke ${permission.emailAddress || permission.type} on ${spreadsheetId}: ${message}`
      );
    }
  }

  if (revoked.length) {
    console.log(
      `✅ [Google Sheets] Revoked access on ${spreadsheetId} for: ${revoked.join(", ")}`
    );
  }

  return revoked;
}

// Delete a spreadsheet with the app's own credentials. Used by cleanup tooling
// and the verification scripts — no seller request path ever deletes a sheet.
export async function deleteSpreadsheet(spreadsheetId) {
  if (!spreadsheetId) return false;

  const auth = await getAuthenticatedClient();

  const drive = google.drive({ version: "v3", auth });

  await withRetry(() => drive.files.delete({ fileId: spreadsheetId }));

  console.log(`🗑️ [Google Sheets] Deleted spreadsheet ${spreadsheetId}`);
  return true;
}

//automatically creates the spreadsheet
export async function createSellerSpreadsheet(shopName, sellerEmail) {
  const auth = await getAuthenticatedClient();

  const sheets = google.sheets({
    version: "v4",
    auth,
  });

  try {
    const spreadsheet = await withRetry(() =>
      sheets.spreadsheets.create({
        requestBody: {
          properties: {
            title: `ShopSphere - ${shopName}`,
          },
          sheets: [
            {
              properties: {
                title: "Products",
              },
            },
          ],
        },
      })
    );

    const spreadsheetId = spreadsheet.data.spreadsheetId;

    // Phase 9 — a new sheet already carries the tab the seller's orders will
    // land in, so checkout never has to create it mid-request.
    try {
      await ensureSheetTab(spreadsheetId, SHEET_TABS.orders, ORDER_HEADERS);
    } catch (ordersTabError) {
      console.error(
        `⚠️ [Google Sheets] Could not create the Orders tab on ${spreadsheetId}: ${ordersTabError.message}`
      );
    }

    // Add the same headers used by the existing ShopSphere system
    await withRetry(() =>
      sheets.spreadsheets.values.update({
        spreadsheetId,
        range: "Products!A1:S1",
        valueInputOption: "RAW",
        requestBody: {
          values: [[
          "productId",
          "sellerId",
          "productName",
          "description",
          "price",
          "stock",
          "discountType",
          "discountValue",
          "category",
          "tags",
          "imageUrls",
          "weight",
          "shippingCost",
          "freeShipping",
          "hasVariants",
          "variants",
          "status",
          "createdAt",
          "updatedAt",
          ]],
        },
      })
    );

    // Create/populate Categories tab and set category dropdown validation on Products!I2:I
    try {
      await syncCategoriesToSpreadsheet(spreadsheetId);
    } catch (categorySyncError) {
      console.error(
        `⚠️ [Google Sheets] Could not sync Categories tab on ${spreadsheetId}: ${categorySyncError.message}`
      );
    }

    console.log(
      `✅ [Google Sheets] Created spreadsheet "${shopName}": ${spreadsheetId}`
    );

    // Hand the sheet to the seller. Best-effort: if the email isn't a Google
    // account the share fails, but the store must still keep its spreadsheet.
    let sharedWith = "";
    if (sellerEmail) {
      try {
        await shareSpreadsheetWithSeller(spreadsheetId, sellerEmail);
        sharedWith = sellerEmail;
      } catch (shareError) {
        const message =
          shareError?.response?.data?.error?.message || shareError.message;
        console.error(
          `⚠️ [Google Sheets] Could not share "${shopName}" with ${sellerEmail}: ${message}`
        );
      }
    }

    return {
      spreadsheetId,
      spreadsheetUrl:
        `https://docs.google.com/spreadsheets/d/${spreadsheetId}/edit`,
      sharedWith,
    };
  } catch (error) {
    const errMessage = error?.response?.data?.error?.message || error.message;
    console.error(`❌ [Google Sheets] Failed to create spreadsheet for "${shopName}": ${errMessage}`);
    throw error;
  }
}

export async function testGoogleIdentity() {
  const auth = await getAuthenticatedClient();

  const oauth2 = google.oauth2({
    version: "v2",
    auth
  });

  const response = await withRetry(() => oauth2.userinfo.get());

  console.log("Google account being used:");
  console.log("Email:", response.data.email);
  console.log("Name:", response.data.name);

  return response.data;
}

/**
 * Synchronize MongoDB active categories to a seller's Google Spreadsheet:
 * 1. Creates the Categories tab if it does not exist (never duplicates it).
 * 2. Writes the category headers (categoryId, categoryName).
 * 3. Populates all active categories from MongoDB.
 * 4. Applies a Google Sheets data validation rule (ONE_OF_RANGE) to Products!I2:I
 *    so sellers have a dropdown with category names from Categories!B2:B.
 *
 * @param {string} spreadsheetId
 * @returns {Promise<{exists: boolean, created: boolean, count: number}>}
 */
export async function syncCategoriesToSpreadsheet(spreadsheetId) {
  if (!spreadsheetId) return { exists: false, created: false, count: 0 };

  const auth = await getAuthenticatedClient();
  const sheets = google.sheets({ version: "v4", auth });

  // 1. Read active categories from MongoDB (sorted for clean display)
  const categories = mongoose.connection.readyState === 1
    ? await Category.find({ isActive: { $ne: false } })
        .sort({ sortOrder: 1, name: 1 })
        .select("_id name")
        .lean()
    : [];

  // 2. Ensure Categories tab exists
  const tabs = await getSheetTabs(spreadsheetId, sheets);
  const categoriesTab = tabs.find((tab) => tab.title === SHEET_TABS.categories);
  const created = !categoriesTab;

  if (created) {
    await withRetry(() =>
      sheets.spreadsheets.batchUpdate({
        spreadsheetId,
        requestBody: {
          requests: [{ addSheet: { properties: { title: SHEET_TABS.categories } } }],
        },
      })
    );
  }

  // 3. Write header row
  await withRetry(() =>
    sheets.spreadsheets.values.update({
      spreadsheetId,
      range: `${SHEET_TABS.categories}!A1:B1`,
      valueInputOption: "RAW",
      requestBody: { values: [CATEGORY_HEADERS] },
    })
  );

  // 4. Populate category data rows (clear old rows first so deleted/inactive categories disappear)
  await clearSheetValues(spreadsheetId, `${SHEET_TABS.categories}!A2:B`);

  if (categories.length > 0) {
    const rows = categories.map((cat) => [cat._id.toString(), cat.name]);
    await withRetry(() =>
      sheets.spreadsheets.values.update({
        spreadsheetId,
        range: `${SHEET_TABS.categories}!A2:B${rows.length + 1}`,
        valueInputOption: "RAW",
        requestBody: { values: rows },
      })
    );
  }

  // 5. Apply category dropdown data validation to Products!I2:I
  const allTabs = await getSheetTabs(spreadsheetId, sheets);
  const productsTab = allTabs.find((tab) => tab.title === SHEET_TABS.products);

  if (productsTab && productsTab.gid !== undefined) {
    try {
      await withRetry(() =>
        sheets.spreadsheets.batchUpdate({
          spreadsheetId,
          requestBody: {
            requests: [
              {
                setDataValidation: {
                  range: {
                    sheetId: productsTab.gid,
                    startRowIndex: 1, // Row 2 downwards (0-indexed, excludes row 1 header)
                    startColumnIndex: 8, // Column I (0-indexed: A=0, B=1, C=2, D=3, E=4, F=5, G=6, H=7, I=8)
                    endColumnIndex: 9, // Column I
                  },
                  rule: {
                    condition: {
                      type: "ONE_OF_RANGE",
                      values: [
                        {
                          userEnteredValue: `='${SHEET_TABS.categories}'!B2:B`,
                        },
                      ],
                    },
                    inputMessage: "Please select a category from the dropdown",
                    strict: true,
                    showCustomUi: true,
                  },
                },
              },
            ],
          },
        })
      );
    } catch (valErr) {
      console.warn(
        `⚠️ [Google Sheets] Could not set data validation on ${spreadsheetId}:`,
        valErr.message
      );
    }
  }

  console.log(
    `✅ [Google Sheets] Synced ${categories.length} categories to spreadsheet ${spreadsheetId}`
  );

  return { exists: true, created, count: categories.length };
}

/**
 * Refresh the Categories tab and dropdown validation for all seller spreadsheets.
 */
export async function syncCategoriesToAllSellerSpreadsheets() {
  const Store = (await import("../models/Store.js")).default;
  const stores = await Store.find({ "googleSheet.spreadsheetId": { $nin: ["", null] } })
    .select("name googleSheet")
    .lean();

  const results = [];
  for (const store of stores) {
    const spreadsheetId = store.googleSheet?.spreadsheetId;
    if (!spreadsheetId) continue;
    try {
      const outcome = await syncCategoriesToSpreadsheet(spreadsheetId);
      results.push({ store: store.name, spreadsheetId, success: true, count: outcome.count });
    } catch (error) {
      const message = error?.response?.data?.error?.message || error.message;
      console.error(`⚠️ [Google Sheets] Category sync failed for ${store.name} (${spreadsheetId}):`, message);
      results.push({ store: store.name, spreadsheetId, success: false, error: message });
    }
  }
  return results;
}