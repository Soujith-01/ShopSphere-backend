import Store from "../../models/Store.js";
import Product from "../../models/Product.js";
import Category from "../../models/Category.js";
import { generateStructuredJSON, AIError } from "../../config/gemini.js";
import { generateSlug } from "../../utils/helpers.js";
import { refreshProductEmbedding } from "./embedding.js";
import { addProductToSheet } from "../googleSheetsServices.js";
import { rememberSheetBaseline } from "../sheetSync.js";

const BOT_SCHEMA = {
  type: "object",
  properties: {
    ready: {
      type: "boolean",
      description:
        "True ONLY when name, numeric price (>= 0), integer stock (>= 0), and a categoryName are all clearly known.",
    },
    reply: {
      type: "string",
      description:
        "If ready is false, politely ask for the missing required details (name, price, stock, or category). If ready is true, briefly confirm the product being added.",
    },
    product: {
      type: "object",
      properties: {
        name: { type: "string" },
        price: { type: "number" },
        stock: { type: "number" },
        categoryName: { type: "string" },
        description: { type: "string" },
        brand: { type: "string" },
        tags: { type: "array", items: { type: "string" } },
        attributes: {
          type: "array",
          items: {
            type: "object",
            properties: {
              name: { type: "string" },
              value: { type: "string" },
            },
            required: ["name", "value"],
          },
        },
      },
    },
  },
  required: ["ready", "reply"],
};

export function resolveCategoryFromList(categoryName, categories = []) {
  const target = String(categoryName ?? "").trim().toLowerCase();
  if (!target || !Array.isArray(categories) || categories.length === 0) return null;

  // 1. Exact name or slug match
  const exact = categories.find(
    (c) => c.name?.toLowerCase() === target || c.slug?.toLowerCase() === target
  );
  if (exact) return exact;

  // 2. Partial match
  const partial = categories.find(
    (c) =>
      c.name?.toLowerCase().includes(target) ||
      target.includes(c.name?.toLowerCase() || "")
  );
  return partial || null;
}

const CATEGORY_AFFINITY = [
  { pattern: /\b(earphone|earphones|earbud|earbuds|headphone|headphones|headset|speaker|speakers|soundbar|mic|microphone|audio|tws|neckband)\b/i, hints: ["audio", "headphone", "electronics"] },
  { pattern: /\b(phone|phones|mobile|mobiles|smartphone|iphone|galaxy|redmi|oneplus|tablet|ipad)\b/i, hints: ["mobile", "tablet", "electronics"] },
  { pattern: /\b(laptop|laptops|notebook|macbook|computer|desktop|monitor|keyboard|mouse|ssd|ram)\b/i, hints: ["laptop", "computer", "electronics"] },
  { pattern: /\b(tv|tvs|television|oled|qled|smart tv)\b/i, hints: ["television", "tv", "electronics"] },
  { pattern: /\b(camera|cameras|dslr|mirrorless|lens|tripod|gopro)\b/i, hints: ["camera", "electronics"] },
  { pattern: /\b(shirt|t-shirt|tshirt|jeans|trouser|jacket|hoodie|kurta|saree|dress|top|wear|apparel)\b/i, hints: ["clothing", "fashion", "men", "women"] },
  { pattern: /\b(shoe|shoes|sneaker|sneakers|sandal|sandals|boot|boots|footwear|slipper)\b/i, hints: ["footwear", "shoe", "fashion"] },
  { pattern: /\b(sofa|couch|chair|table|desk|bed|mattress|wardrobe|furniture)\b/i, hints: ["furniture", "home"] },
  { pattern: /\b(watch|watches|smartwatch|bag|backpack|wallet|sunglass|sunglasses|belt)\b/i, hints: ["accessories", "fashion", "watch"] },
  { pattern: /\b(tyre|tyres|tire|tires|helmet|car|bike|automotive)\b/i, hints: ["automotive", "auto", "accessories"] },
];

/**
 * Resolve category from explicit categoryName first; if missing or unmatched,
 * automatically infer the closest category from product name/description/tags.
 */
export function inferCategoryForProduct({ name = "", description = "", tags = [], categoryName = "" }, categories = []) {
  if (!Array.isArray(categories) || categories.length === 0) return null;

  const explicit = resolveCategoryFromList(categoryName, categories);
  if (explicit) return explicit;

  const text = [name, description, ...(Array.isArray(tags) ? tags : [])].join(" ").toLowerCase();
  if (!text.trim()) return null;

  // Score each category by direct word overlap + affinity hints
  const scores = new Map(categories.map((c) => [c, 0]));

  for (const c of categories) {
    const words = String(c.name || "")
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter((w) => w.length >= 3);
    for (const w of words) {
      if (text.includes(w)) scores.set(c, scores.get(c) + 3);
    }
  }

  for (const rule of CATEGORY_AFFINITY) {
    if (rule.pattern.test(text)) {
      for (let i = 0; i < rule.hints.length; i++) {
        const hint = rule.hints[i];
        const weight = rule.hints.length - i + 2; // earlier hint = more specific
        for (const c of categories) {
          const cname = String(c.name || "").toLowerCase();
          const cslug = String(c.slug || "").toLowerCase();
          if (cname.includes(hint) || cslug.includes(hint)) {
            scores.set(c, scores.get(c) + weight);
          }
        }
      }
    }
  }

  let best = null;
  let bestScore = 0;
  for (const [cat, score] of scores.entries()) {
    if (score > bestScore) {
      bestScore = score;
      best = cat;
    }
  }

  return best;
}

/**
 * Deterministic fallback parser when Gemini returns invalid JSON or is busy.
 * Handles prompts like:
 *   "Add Boat Rockerz 255 Bluetooth Earphones for ₹1299, 25 in stock, under Audio & Headphones"
 */
export function simpleParseSellerProduct(message, categories = []) {
  const raw = String(message ?? "").trim();
  let price = null;
  let stock = null;
  let category = null;

  const priceMatch = raw.match(/(?:₹|rs\.?|inr|price|for)\s*[:\-]?\s*(\d[\d,]*)/i);
  if (priceMatch) price = Number(priceMatch[1].replace(/,/g, ""));

  const stockMatch =
    raw.match(/(\d+)\s*(?:in\s+stock|units?|pcs|pieces|qty)/i) ||
    raw.match(/(?:stock|qty|quantity)\s*[:\-]?\s*(\d+)/i);
  if (stockMatch) stock = Number(stockMatch[1]);

  const lower = raw.toLowerCase();
  for (const c of categories) {
    if (c.name && lower.includes(c.name.toLowerCase())) {
      category = c;
      break;
    }
  }
  if (!category) {
    const underCat = raw.match(/(?:under|in|category)\s+([a-z0-9 &\-\/]+)$/i);
    if (underCat) category = resolveCategoryFromList(underCat[1], categories);
  }

  let name = raw
    .replace(/^(?:add|create|list|publish)\s+/i, "")
    .replace(/\b(?:for|price|at)\s*[:\-]?\s*(?:₹|rs\.?|inr)?\s*\d[\d,]*/gi, "")
    .replace(/(?:₹|rs\.?|inr)\s*\d[\d,]*/gi, "")
    .replace(/\d+\s*(?:in\s+stock|units?|pcs|pieces|qty)/gi, "")
    .replace(/(?:stock|qty|quantity)\s*[:\-]?\s*\d+/gi, "")
    .replace(/(?:under|in|category)\s+[a-z0-9 &\-\/]+$/i, "");

  if (category?.name) {
    name = name.replace(new RegExp(category.name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "ig"), "");
  }
  name = name.replace(/[,]+/g, " ").replace(/\s+/g, " ").trim();

  if (!category && name) {
    category = inferCategoryForProduct({ name }, categories);
  }

  const ready = Boolean(
    name &&
      price !== null &&
      !Number.isNaN(price) &&
      price >= 0 &&
      stock !== null &&
      Number.isInteger(stock) &&
      stock >= 0 &&
      category
  );

  const missing = [];
  if (!name) missing.push("product name");
  if (price === null || Number.isNaN(price)) missing.push("price (₹)");
  if (stock === null || !Number.isInteger(stock)) missing.push("stock quantity");
  if (!category) missing.push("category");

  return {
    ready,
    reply: ready
      ? `Adding "${name}" to your store.`
      : `Please provide the ${missing.join(", ")} so I can add this product.`,
    product: {
      name,
      price: price ?? undefined,
      stock: stock ?? undefined,
      categoryName: category?.name || "",
      description: "",
      tags: [],
      attributes: [],
    },
  };
}

export async function extractSellerProductIntent({
  message,
  history = [],
  categories = [],
  deps = {},
}) {
  const trimmed = String(message ?? "").trim();
  if (!trimmed) {
    throw new AIError("Message is required", "AI_INVALID_RESPONSE");
  }

  const categoryNames = categories.map((c) => c.name).filter(Boolean).join(", ");
  const historyLines = (Array.isArray(history) ? history : [])
    .filter((m) => m && typeof m.content === "string" && m.content.trim())
    .slice(-8)
    .map((m) => `${m.role === "assistant" ? "Bot" : "Seller"}: ${m.content.trim()}`);

  const prompt = [
    "You are an AI product-listing assistant for sellers on an Indian e-commerce marketplace.",
    "A seller wants to add a product by describing it in chat.",
    "Required fields to create a product: name, price (INR >= 0), stock (integer >= 0), and categoryName.",
    categoryNames ? `Available categories: ${categoryNames}` : "",
    "RULES:",
    "- Combine details from the recent conversation and the seller's latest message.",
    "- If the seller didn't explicitly state a category, automatically infer the best matching `categoryName` from Available categories based on the product name/description.",
    "- Set `ready: true` when name, price, stock, and a matching categoryName are known.",
    "- If name, price, or stock is missing, set `ready: false` and ask specifically for the missing field(s) in `reply`.",
    "- Keep `reply` very short (under 15 words). Keep `description` to 1 short sentence using ONLY facts provided.",
    "- Keep `tags` to at most 4 items and `attributes` to at most 4 items.",
    "",
    ...(historyLines.length ? ["Recent conversation:", ...historyLines, ""] : []),
    `Seller message: "${trimmed}"`,
  ]
    .filter(Boolean)
    .join("\n");

  try {
    return await generateStructuredJSON({
      prompt,
      schema: BOT_SCHEMA,
      maxOutputTokens: 2048,
      deps,
    });
  } catch (err) {
    console.error(`[AI] Seller product bot JSON failed (${err.code || err.message}) — using fallback parser`);
    return simpleParseSellerProduct(trimmed, categories);
  }
}

export async function createProductFromBot({
  sellerId,
  message,
  history = [],
  images = [],
  deps = {},
}) {
  const findStoreFn =
    deps.findStoreFn ||
    ((id) => Store.findOne({ seller: id }).select("_id googleSheet").lean());
  const fetchCategoriesFn =
    deps.fetchCategoriesFn ||
    (() => Category.find({ isActive: true }).select("_id name slug").lean());

  const ownStore = await findStoreFn(sellerId);
  if (!ownStore) {
    return {
      created: false,
      reply: "Please create your store first in the My Store tab before adding products.",
      product: null,
    };
  }

  const categories = await fetchCategoriesFn();
  const intent = await extractSellerProductIntent({
    message,
    history,
    categories,
    deps,
  });

  if (!intent?.ready || !intent?.product) {
    return {
      created: false,
      reply:
        intent?.reply ||
        "Please provide the product name, price (₹), stock quantity, and category.",
      product: null,
    };
  }

  const p = intent.product;
  const name = String(p.name ?? "").trim();
  const price = Number(p.price);
  const stock = Number(p.stock);
  const category = inferCategoryForProduct(
    {
      name,
      description: p.description || "",
      tags: p.tags || [],
      categoryName: p.categoryName || "",
    },
    categories
  );

  if (!name || Number.isNaN(price) || price < 0 || !Number.isInteger(stock) || stock < 0) {
    return {
      created: false,
      reply:
        "Please make sure the product has a valid name, non-negative price, and whole-number stock quantity.",
      product: null,
    };
  }

  if (!category) {
    const sampleCats = categories.slice(0, 8).map((c) => c.name).join(", ");
    return {
      created: false,
      reply: `I couldn't match the category "${p.categoryName || ""}". Please pick one of: ${sampleCats}`,
      product: null,
    };
  }

  const attributes = Array.isArray(p.attributes)
    ? p.attributes
        .filter((a) => a && a.name && a.value)
        .map((a) => ({ name: String(a.name).trim(), value: String(a.value).trim() }))
    : [];
  if (p.brand && !attributes.some((a) => a.name.toLowerCase() === "brand")) {
    attributes.unshift({ name: "Brand", value: String(p.brand).trim() });
  }

  const normalizedImages = (Array.isArray(images) ? images : [])
    .filter((img) => img && typeof img.url === "string" && img.url.trim())
    .map((img, i) => ({
      url: img.url.trim(),
      publicId: img.publicId || "",
      alt: name,
      sortOrder: i,
    }));

  const createProductFn =
    deps.createProductFn ||
    (async (doc) => {
      let slug = generateSlug(doc.name);
      const existingSlug = await Product.findOne({ slug }).select("_id").lean();
      if (existingSlug) slug = `${slug}-${Date.now().toString(36)}`;
      return Product.create({ ...doc, slug });
    });

  const created = await createProductFn({
    seller: sellerId,
    store: ownStore._id,
    name,
    description: String(p.description || "").trim(),
    price,
    stock,
    category: category._id,
    tags: Array.isArray(p.tags)
      ? p.tags.map((t) => String(t).trim()).filter(Boolean).slice(0, 15)
      : [],
    attributes,
    images: normalizedImages,
    status: "active",
    publishedAt: new Date(),
  });

  // Fire-and-forget embedding + optional Google Sheet sync
  if (!deps.createProductFn && created?._id) {
    refreshProductEmbedding(created._id);
    if (ownStore.googleSheet?.spreadsheetId) {
      addProductToSheet(
        {
          productId: created._id.toString(),
          sellerId: String(sellerId),
          productName: created.name,
          description: created.description,
          price: created.price,
          stock: created.stock,
          discountType: "None",
          discountValue: 0,
          category: category.name,
          tags: created.tags || [],
          imageUrls: (created.images || []).map((img) => img.url),
          weight: 0,
          shippingCost: 0,
          freeShipping: false,
          hasVariants: false,
          variants: [],
          status: created.status,
          createdAt: created.createdAt?.toISOString(),
          updatedAt: created.updatedAt?.toISOString(),
        },
        ownStore.googleSheet.spreadsheetId
      )
        .then(() => rememberSheetBaseline(created))
        .catch(() => {});
    }
  }

  const formattedPrice = `₹${Number(price).toLocaleString("en-IN")}`;
  const structuredReply = [
    "This product has been added and is now live:",
    `• Name: ${name}`,
    `• Price: ${formattedPrice}`,
    `• Stock: ${stock} in stock`,
    `• Category: ${category.name}`,
    ...(p.brand ? [`• Brand: ${p.brand}`] : []),
    "• Status: Active & Visible",
  ].join("\n");

  return {
    created: true,
    reply: structuredReply,
    product: created,
    categoryName: category.name,
  };
}
