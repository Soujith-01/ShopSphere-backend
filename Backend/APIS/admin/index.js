import { Router } from "express";
import { protect, authorize } from "../../middlewares/authMiddleware.js";
import users from "./users.js";
import sellers from "./sellers.js";
import delivery from "./delivery.js";
import products from "./products.js";
import categories from "./categories.js";
import coupons from "./coupons.js";
import orders from "./orders.js";
import returns from "./returns.js";
import analytics from "./analytics.js";
import notifications from "./notifications.js";
import sheets from "./sheets.js";

const router = Router();

// Sheets guards itself: /health needs an admin session, /run-sync also accepts
// the SHEETS_CRON_SECRET header so an external cron can wake a sleeping host.
router.use("/sheets", sheets);

router.use(protect, authorize("admin"));

router.use("/users", users);
router.use("/sellers", sellers);
router.use("/delivery", delivery);
router.use("/products", products);
router.use("/categories", categories);
router.use("/coupons", coupons);
router.use("/orders", orders);
router.use("/returns", returns);
router.use("/analytics", analytics);
router.use("/notifications", notifications);

export default router;
