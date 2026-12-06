/**
 * Google Sheets operations that an operator needs, not a seller.
 *
 * Mounted before the admin router's own protect/authorize middleware because
 * POST /run-sync also accepts an external cron secret: hosting that sleeps
 * cannot keep the 5-minute timer alive, so a cron service wakes the cycle
 * instead of the process doing it itself.
 */
import { Router } from "express";
import crypto from "crypto";
import { protect, authorize } from "../../middlewares/authMiddleware.js";
import { testSheetsConnection, verifyGoogleToken } from "../../services/googleSheetsServices.js";
import { getSheetSyncHealth, runSheetSyncOnce } from "../../services/sheetSync.js";

const router = Router();

// Constant-time compare so the secret cannot be guessed one byte at a time.
function matchesCronSecret(provided) {
  const expected = process.env.SHEETS_CRON_SECRET || "";
  if (!expected || !provided) return false;

  const given = Buffer.from(String(provided));
  const wanted = Buffer.from(expected);

  return given.length === wanted.length && crypto.timingSafeEqual(given, wanted);
}

// Accept either the cron secret header or a normal admin session.
function adminOrCron(req, res, next) {
  const provided = req.get("x-cron-secret") || req.get("x-sheets-cron-secret");
  if (matchesCronSecret(provided)) return next();

  return protect(req, res, (error) => {
    if (error) return next(error);
    return authorize("admin")(req, res, next);
  });
}

// GET /api/admin/sheets/health — last cycle, last error and token state.
router.get("/health", protect, authorize("admin"), async (req, res) => {
  const health = getSheetSyncHealth();

  let tokenValid = false;
  let tokenError = null;

  try {
    await testSheetsConnection();
    tokenValid = true;
  } catch (error) {
    tokenError = error?.response?.data?.error?.message || error.message;

    // A missing GOOGLE_SPREADSHEET_ID (or a sheet the app cannot open) says
    // nothing about the token itself, so fall back to a token-only check.
    if (/spreadsheet|not found|does not exist|404/i.test(String(tokenError))) {
      try {
        await verifyGoogleToken();
        tokenValid = true;
        tokenError = null;
      } catch (tokenCheckError) {
        tokenError = tokenCheckError?.response?.data?.error?.message || tokenCheckError.message;
      }
    }
  }

  res.json({
    success: true,
    data: {
      ...health,
      tokenValid,
      tokenError,
      checkedAt: new Date().toISOString(),
    },
  });
});

// POST /api/admin/sheets/run-sync — run one cycle now (admin or cron secret).
router.post("/run-sync", adminOrCron, async (req, res) => {
  const fromCron = Boolean(req.get("x-cron-secret") || req.get("x-sheets-cron-secret"));

  try {
    const outcome = await runSheetSyncOnce({ source: fromCron ? "cron" : "manual" });

    if (outcome.skipped) {
      return res.status(409).json({
        success: false,
        message: "A Google Sheets sync is already running",
        data: getSheetSyncHealth(),
      });
    }

    res.json({
      success: true,
      message: "Google Sheets sync completed",
      data: outcome.summary,
    });
  } catch (error) {
    const message = error?.response?.data?.error?.message || error.message;
    console.error(`❌ [SheetsAdmin] Run-sync failed: ${message}`);

    res.status(502).json({
      success: false,
      message: `Google Sheets sync failed: ${message}`,
      data: getSheetSyncHealth(),
    });
  }
});

export default router;
