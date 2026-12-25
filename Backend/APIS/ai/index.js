import { Router } from "express";
import { body, param, query } from "express-validator";
import { rateLimit } from "express-rate-limit";
import { protect } from "../../middlewares/authMiddleware.js";
import { requireSeller } from "../../middlewares/sellerMiddleware.js";
import { validate } from "../../middlewares/validateMiddleware.js";
import { isGeminiConfigured } from "../../config/gemini.js";
import { generateProductDescription } from "../../services/ai/description.js";
import { generateDescriptionChat } from "../../services/ai/chat.js";
import { fetchImageAsBase64 } from "../../services/ai/image.js";
import { searchProducts } from "../../services/ai/search.js";
import { ragSearchProducts } from "../../services/ai/ragSearch.js";
import { getSearchSuggestions } from "../../services/ai/suggestions.js";
import { getRecommendations } from "../../services/ai/recommendations.js";
import { naturalSearch } from "../../services/ai/naturalSearch.js";
import { shoppingAssistantChat } from "../../services/ai/shoppingChat.js";
import { summarizeProductReviews } from "../../services/ai/reviewSummary.js";
import { visualSearchByImage } from "../../services/ai/visualSearch.js";
import { createProductFromBot } from "../../services/ai/sellerProductBot.js";
import { uploadSingleImage, imageUploadErrors } from "../../middlewares/imageUpload.js";
import UserEvent from "../../models/UserEvent.js";
import Product from "../../models/Product.js";

const router = Router();

// Per-endpoint rate limits (IP-based). AI calls are expensive — keep them tight.
const aiLimiter = (windowMs, limit, message) =>
  rateLimit({
    windowMs,
    limit,
    standardHeaders: "draft-8",
    legacyHeaders: false,
    message: { success: false, message },
  });

// 503 when GEMINI_API_KEY is missing (only for endpoints that strictly need AI)
const requireAI = (req, res, next) => {
  if (!isGeminiConfigured()) {
    return res.status(503).json({
      success: false,
      message: "AI service is not configured (GEMINI_API_KEY missing)",
    });
  }
  next();
};

// Shared validation for the optional product data block (used by the
// description generator and the Ask-AI chat endpoint).
const productDataValidation = [
  body("brand").optional().trim().isLength({ max: 100 }).withMessage("Brand must be at most 100 characters"),
  body("category").optional().trim().isLength({ max: 100 }).withMessage("Category must be at most 100 characters"),
  body("attributes")
    .optional()
    .custom((v) => {
      if (v === null || typeof v !== "object") return false;
      if (Array.isArray(v)) {
        return v.every(
          (a) =>
            a &&
            typeof a === "object" &&
            typeof a.name === "string" &&
            a.name.length <= 100 &&
            typeof a.value === "string" &&
            a.value.length <= 200
        );
      }
      return Object.values(v).every((val) => typeof val === "string" && val.length <= 200);
    })
    .withMessage("attributes must be an object or an array of { name, value } (max 200 chars per value)"),
  body("features").optional().isArray({ max: 20 }).withMessage("features must be an array of max 20 items"),
  body("features.*").isString().isLength({ max: 200 }).withMessage("Each feature must be a string (max 200 chars)"),
  body("tags").optional().isArray({ max: 20 }).withMessage("tags must be an array of max 20 items"),
  body("tags.*").isString().isLength({ max: 100 }).withMessage("Each tag must be a string (max 100 chars)"),
];

// ---------------------------------------------------------------------------
// POST /api/ai/product-description
// Generate a professional product description + 4-6 selling points with Gemini.
// Only authenticated SELLERS. Uses ONLY the supplied product data — no invented facts.
// Optional `imageUrl` (a Cloudinary URL from the product form) is fetched
// server-side and sent to Gemini as an image part; if it can't be fetched the
// request degrades gracefully to text-only.
// ---------------------------------------------------------------------------
router.post(
  "/product-description",
  aiLimiter(15 * 60 * 1000, 10, "Too many AI description requests. Try again later."),
  protect,
  requireSeller,
  [
    body("name")
      .trim()
      .notEmpty()
      .withMessage("Product name is required")
      .isLength({ max: 200 })
      .withMessage("Name must be at most 200 characters"),
    ...productDataValidation,
    body("imageUrl").optional().trim().isLength({ max: 500 }).withMessage("imageUrl must be at most 500 characters"),
  ],
  validate,
  requireAI,
  async (req, res) => {
    const { name, brand = "", category = "", attributes = {}, features = [], tags = [], imageUrl = "" } = req.body;

    const image = await fetchImageAsBase64(imageUrl);
    const result = await generateProductDescription({
      name,
      brand,
      category,
      attributes,
      features,
      tags,
      image,
    });

    res.json({
      success: true,
      data: {
        description: result.description,
        sellingPoints: result.sellingPoints,
      },
    });
  }
);

// ---------------------------------------------------------------------------
// POST /api/ai/product-description/chat
// Ask-AI assistant for the seller product form. The seller chats with Gemini
// ("make it shorter", "add selling points", …) with the current product fields
// and image as context. Returns a plain-text reply the seller can apply.
// ---------------------------------------------------------------------------
router.post(
  "/product-description/chat",
  aiLimiter(15 * 60 * 1000, 30, "Too many AI chat requests. Try again later."),
  protect,
  requireSeller,
  [
    body("message")
      .trim()
      .notEmpty()
      .withMessage("Message is required")
      .isLength({ max: 1000 })
      .withMessage("Message must be at most 1000 characters"),
    body("product").optional().isObject().withMessage("product must be an object"),
    body("product.name").optional().trim().isLength({ max: 200 }).withMessage("Product name must be at most 200 characters"),
    body("product.description").optional().trim().isLength({ max: 4000 }).withMessage("Description must be at most 4000 characters"),
    body("product.brand").optional().trim().isLength({ max: 100 }).withMessage("Brand must be at most 100 characters"),
    body("product.category").optional().trim().isLength({ max: 100 }).withMessage("Category must be at most 100 characters"),
    body("product.attributes")
      .optional()
      .custom((v) => {
        if (v === null || typeof v !== "object") return false;
        if (Array.isArray(v)) {
          return v.every(
            (a) =>
              a &&
              typeof a === "object" &&
              typeof a.name === "string" &&
              a.name.length <= 100 &&
              typeof a.value === "string" &&
              a.value.length <= 200
          );
        }
        return Object.values(v).every((val) => typeof val === "string" && val.length <= 200);
      })
      .withMessage("product.attributes must be an object or an array of { name, value } (max 200 chars per value)"),
    body("product.features").optional().isArray({ max: 20 }).withMessage("product.features must be an array of max 20 items"),
    body("product.features.*").isString().isLength({ max: 200 }).withMessage("Each feature must be a string (max 200 chars)"),
    body("product.tags").optional().isArray({ max: 20 }).withMessage("product.tags must be an array of max 20 items"),
    body("product.tags.*").isString().isLength({ max: 100 }).withMessage("Each tag must be a string (max 100 chars)"),
    body("history").optional().isArray({ max: 20 }).withMessage("history must be an array of max 20 items"),
    body("history.*.role").isIn(["user", "assistant"]).withMessage("history role must be 'user' or 'assistant'"),
    body("history.*.content").isString().isLength({ max: 2000 }).withMessage("Each history message must be at most 2000 characters"),
    body("imageUrl").optional().trim().isLength({ max: 500 }).withMessage("imageUrl must be at most 500 characters"),
  ],
  validate,
  requireAI,
  async (req, res) => {
    const { message, product = {}, history = [], imageUrl = "" } = req.body;

    const image = await fetchImageAsBase64(imageUrl);
    const reply = await generateDescriptionChat({ message, product, history, image });

    res.json({
      success: true,
      data: { reply },
    });
  }
);

// ---------------------------------------------------------------------------
// GET /api/ai/search?q=<query>
// Semantic search: query → Gemini embedding → Atlas Vector Search → filters → pagination.
// Gracefully falls back to the normal keyword search if AI/vector search is unavailable.
// ---------------------------------------------------------------------------
router.get(
  "/search",
  aiLimiter(60 * 1000, 60, "Too many search requests. Try again later."),
  [
    query("q").trim().notEmpty().withMessage("q (search query) is required").isLength({ max: 200 }).withMessage("Query must be at most 200 characters"),
    query("category").optional().isMongoId().withMessage("category must be a valid ObjectId"),
    query("subCategory").optional().isMongoId().withMessage("subCategory must be a valid ObjectId"),
    query("seller").optional().isMongoId().withMessage("seller must be a valid ObjectId"),
    query("store").optional().isMongoId().withMessage("store must be a valid ObjectId"),
    query("brand").optional().trim().isLength({ max: 100 }).withMessage("brand must be at most 100 characters"),
    query("minPrice").optional().isFloat({ min: 0 }).withMessage("minPrice must be a number >= 0"),
    query("maxPrice").optional().isFloat({ min: 0 }).withMessage("maxPrice must be a number >= 0"),
    query("rating").optional().isFloat({ min: 0, max: 5 }).withMessage("rating must be between 0 and 5"),
    query("availability").optional().isIn(["in_stock", "any"]).withMessage("availability must be 'in_stock' or 'any'"),
    query("mode").optional().isIn(["auto", "vector", "keyword"]).withMessage("mode must be 'auto', 'vector' or 'keyword'"),
    query("rag").optional().isBoolean().withMessage("rag must be a boolean"),
    query("page").optional().isInt({ min: 1 }).withMessage("page must be an integer >= 1"),
    query("limit").optional().isInt({ min: 1, max: 100 }).withMessage("limit must be an integer 1-100"),
  ],
  validate,
  async (req, res) => {
    const {
      q,
      category,
      subCategory,
      seller,
      store,
      brand,
      minPrice,
      maxPrice,
      rating,
      availability,
      mode = "auto",
      rag = false,
      page = 1,
      limit = 20,
    } = req.query;

    const useRag = rag === true || rag === "true";
    const searchArgs = {
      query: q,
      filters: { category, subCategory, seller, store, brand, minPrice, maxPrice, rating, availability },
      page,
      limit,
      mode,
    };

    const result = useRag
      ? await ragSearchProducts(searchArgs)
      : await searchProducts(searchArgs);

    res.json({
      success: true,
      data: result.products,
      pagination: result.pagination,
      searchMode: result.searchMode,
      ...(useRag ? { rag: result.rag ?? null } : {}),
    });
  }
);

// ---------------------------------------------------------------------------
// GET /api/ai/search-suggestions?q=<partial>&limit=<n>
// Search autocomplete: Gemini generates product search phrases for a partial
// query. Gracefully falls back to real catalog names if AI is unavailable.
// ---------------------------------------------------------------------------
router.get(
  "/search-suggestions",
  aiLimiter(60 * 1000, 60, "Too many suggestion requests. Try again later."),
  [
    query("q").trim().notEmpty().withMessage("q (partial query) is required").isLength({ max: 100 }).withMessage("Query must be at most 100 characters"),
    query("limit").optional().isInt({ min: 1, max: 10 }).withMessage("limit must be an integer 1-10"),
  ],
  validate,
  async (req, res) => {
    const { q, limit = 6 } = req.query;
    const suggestions = await getSearchSuggestions({ query: q, limit: Number(limit) });
    res.json({ success: true, data: suggestions });
  }
);

// ---------------------------------------------------------------------------
// POST /api/ai/events
// Record a user behavior event (VIEW, CLICK, SEARCH, WISHLIST, ADD_TO_CART, PURCHASE).
// userId always comes from the JWT — client-supplied userId is never trusted.
// ---------------------------------------------------------------------------
router.post(
  "/events",
  aiLimiter(60 * 1000, 120, "Too many event requests. Try again later."),
  protect,
  [
    body("productId").isMongoId().withMessage("productId must be a valid ObjectId"),
    body("eventType")
      .isIn(["VIEW", "CLICK", "SEARCH", "WISHLIST", "ADD_TO_CART", "PURCHASE"])
      .withMessage("eventType must be VIEW, CLICK, SEARCH, WISHLIST, ADD_TO_CART or PURCHASE"),
    body("metadata").optional().isObject().withMessage("metadata must be an object"),
  ],
  validate,
  async (req, res) => {
    const { productId, eventType, metadata = {} } = req.body;

    // Verify the product exists (reject garbage events early)
    const product = await Product.exists({ _id: productId });
    if (!product) {
      return res.status(404).json({ success: false, message: "Product not found" });
    }

    const event = await UserEvent.create({
      userId: req.user._id, // from JWT — never from the client
      productId,
      eventType: eventType.toUpperCase(),
      metadata,
    });

    res.status(201).json({ success: true, data: event });
  }
);

// ---------------------------------------------------------------------------
// GET /api/ai/recommendations
// Behavior-based recommendations (weighted events + wishlist + cart + purchase history
// → interest vector → Atlas vector search). New users get popular/high-rated fallback.
// ---------------------------------------------------------------------------
router.get(
  "/recommendations",
  aiLimiter(60 * 1000, 30, "Too many recommendation requests. Try again later."),
  protect,
  [
    query("page").optional().isInt({ min: 1 }).withMessage("page must be an integer >= 1"),
    query("limit").optional().isInt({ min: 1, max: 50 }).withMessage("limit must be an integer 1-50"),
    query("category").optional().isMongoId().withMessage("category must be a valid ObjectId"),
    query("subCategory").optional().isMongoId().withMessage("subCategory must be a valid ObjectId"),
    query("seller").optional().isMongoId().withMessage("seller must be a valid ObjectId"),
    query("minPrice").optional().isFloat({ min: 0 }).withMessage("minPrice must be a number >= 0"),
    query("maxPrice").optional().isFloat({ min: 0 }).withMessage("maxPrice must be a number >= 0"),
  ],
  validate,
  async (req, res) => {
    const { page = 1, limit = 20, category, subCategory, seller, minPrice, maxPrice } = req.query;

    const result = await getRecommendations(req.user._id, {
      page,
      limit,
      filters: { category, subCategory, seller, minPrice, maxPrice },
    });

    res.json({
      success: true,
      data: result.products,
      pagination: result.pagination,
      source: result.source, // "behavior" | "popular"
    });
  }
);

// ---------------------------------------------------------------------------
// POST /api/ai/natural-search
// Natural language product search: "headphones for gaming under 3000"
// → Gemini parses into filters → actual database search → results.
// Never invents products — only searches what exists in the catalog.
// ---------------------------------------------------------------------------
router.post(
  "/natural-search",
  aiLimiter(60 * 1000, 20, "Too many AI search requests. Try again later."),
  protect,
  [
    body("query")
      .trim()
      .notEmpty()
      .withMessage("query is required")
      .isLength({ max: 300 })
      .withMessage("Query must be at most 300 characters"),
    body("page").optional().isInt({ min: 1 }).withMessage("page must be an integer >= 1"),
    body("limit").optional().isInt({ min: 1, max: 50 }).withMessage("limit must be an integer 1-50"),
  ],
  validate,
  async (req, res) => {
    const { query, page = 1, limit = 20 } = req.body;

    const result = await naturalSearch({ query, page, limit });

    res.json({
      success: true,
      data: result.products,
      pagination: result.pagination,
      searchMode: result.searchMode,
      parsedQuery: result.parsedQuery,
    });
  }
);

// ---------------------------------------------------------------------------
// POST /api/ai/shopping-chat
// Multi-turn RAG shopping assistant: parses intent, retrieves real products,
// and replies with grounded recommendations + clickable product cards.
// ---------------------------------------------------------------------------
router.post(
  "/shopping-chat",
  aiLimiter(60 * 1000, 30, "Too many shopping assistant requests. Try again later."),
  [
    body("message")
      .trim()
      .notEmpty()
      .withMessage("message is required")
      .isLength({ max: 500 })
      .withMessage("Message must be at most 500 characters"),
    body("history").optional().isArray({ max: 12 }).withMessage("history must be an array of max 12 items"),
    body("history.*.role").isIn(["user", "assistant"]).withMessage("history role must be 'user' or 'assistant'"),
    body("history.*.content").isString().isLength({ max: 1000 }).withMessage("history content must be at most 1000 chars"),
    body("category").optional().isMongoId().withMessage("category must be a valid ObjectId"),
    body("minPrice").optional().isFloat({ min: 0 }).withMessage("minPrice must be >= 0"),
    body("maxPrice").optional().isFloat({ min: 0 }).withMessage("maxPrice must be >= 0"),
  ],
  validate,
  async (req, res) => {
    const { message, history = [], category, minPrice, maxPrice } = req.body;
    const result = await shoppingAssistantChat({
      message,
      history,
      filters: { category, minPrice, maxPrice },
    });

    res.json({
      success: true,
      data: {
        reply: result.reply,
        products: result.products,
        searchMode: result.searchMode,
        parsedQuery: result.parsedQuery,
      },
    });
  }
);

// ---------------------------------------------------------------------------
// GET /api/ai/review-summary/:productId
// Summarizes approved customer reviews into overview + pros + cons.
// ---------------------------------------------------------------------------
router.get(
  "/review-summary/:productId",
  aiLimiter(60 * 1000, 40, "Too many review summary requests. Try again later."),
  [param("productId").isMongoId().withMessage("productId must be a valid ObjectId")],
  validate,
  async (req, res) => {
    const result = await summarizeProductReviews({ productId: req.params.productId });
    res.json({ success: true, data: result });
  }
);

// ---------------------------------------------------------------------------
// POST /api/ai/visual-search
// Accepts a multipart image upload ("image"), identifies the product via
// Gemini vision, and runs RAG semantic search against the catalog.
// ---------------------------------------------------------------------------
router.post(
  "/visual-search",
  aiLimiter(60 * 1000, 15, "Too many visual search requests. Try again later."),
  uploadSingleImage,
  imageUploadErrors,
  requireAI,
  async (req, res) => {
    if (!req.file) {
      return res.status(400).json({
        success: false,
        message: "Please upload an image file (JPG, PNG, or WEBP)",
      });
    }

    const result = await visualSearchByImage({
      imageBuffer: req.file.buffer,
      mimeType: req.file.mimetype,
      category: req.body?.category || undefined,
      page: req.query?.page || 1,
      limit: req.query?.limit || 12,
    });

    res.json({
      success: true,
      data: result.products,
      pagination: result.pagination,
      searchMode: result.searchMode,
      rag: result.rag ?? null,
      detected: result.detected,
    });
  }
);

// ---------------------------------------------------------------------------
// POST /api/ai/seller/product-bot
// Conversational seller bot to create and publish a product directly from chat.
// ---------------------------------------------------------------------------
router.post(
  "/seller/product-bot",
  aiLimiter(60 * 1000, 25, "Too many AI product bot requests. Try again later."),
  protect,
  requireSeller,
  [
    body("message")
      .trim()
      .notEmpty()
      .withMessage("Message is required")
      .isLength({ max: 1500 })
      .withMessage("Message must be at most 1500 characters"),
    body("history").optional().isArray({ max: 12 }).withMessage("history must be an array of max 12 items"),
    body("history.*.role").isIn(["user", "assistant"]).withMessage("history role must be 'user' or 'assistant'"),
    body("history.*.content").isString().isLength({ max: 1500 }).withMessage("history content too long"),
    body("images").optional().isArray({ max: 5 }).withMessage("images must be an array of max 5 items"),
  ],
  validate,
  requireAI,
  async (req, res) => {
    const { message, history = [], images = [] } = req.body;
    const result = await createProductFromBot({
      sellerId: req.seller._id,
      message,
      history,
      images,
    });

    res.status(result.created ? 201 : 200).json({
      success: true,
      data: result,
    });
  }
);

export default router;