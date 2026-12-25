import crypto from "crypto";
import Product from "../../models/Product.js";
import Variant from "../../models/Variant.js";
// Register the Category model so population works in scripts too.
import "../../models/Category.js";
import { generateEmbedding, AIError } from "../../config/gemini.js";
import { normalizeAIProductFields, buildProductEmbeddingText } from "./productText.js";

// ---------------------------------------------------------------------------
// Query embeddings
// ---------------------------------------------------------------------------
export async function generateQueryEmbedding(query, deps = {}) {
  const text = String(query ?? "").trim().slice(0, 1000);
  if (!text) {
    throw new AIError("Search query is empty", "AI_INVALID_RESPONSE");
  }
  return generateEmbedding({ text, deps });
}

// ---------------------------------------------------------------------------
// Product embeddings
// ---------------------------------------------------------------------------
// Stable fingerprint of a product's embedding text.
export function fingerprintEmbeddingText(text) {
  return crypto.createHash("sha256").update(String(text)).digest("hex");
}

// Load the product (with variants) and build its canonical embedding text
// plus the fingerprint of that text. Shared by the live refresh and the
// backfill script so both always use the same text.
export async function prepareProductEmbedding(productOrId) {
  const product =
    typeof productOrId === "object"
      ? productOrId
      : await Product.findById(productOrId).populate("category", "name");

  if (!product) {
    throw new AIError("Product not found", "AI_INVALID_RESPONSE");
  }

  let variants = [];
  if (product.hasVariants) {
    variants = await Variant.find({ product: product._id, isActive: true })
      .select("label sku options")
      .lean();
  }

  const doc = product.toObject ? product.toObject() : product;
  const normalized = normalizeAIProductFields({ ...doc, variants });
  const text = buildProductEmbeddingText(normalized);

  if (!text.trim()) {
    throw new AIError("Product has no searchable text", "AI_INVALID_RESPONSE");
  }

  return { product, text, hash: fingerprintEmbeddingText(text) };
}

// Embeds the product's full searchable text and returns the vector.
export async function generateProductEmbedding(productOrId, deps = {}) {
  const { text } = await prepareProductEmbedding(productOrId);
  return generateEmbedding({ text, deps });
}

// ---------------------------------------------------------------------------
// Change detection — only regenerate when searchable info changes
// ---------------------------------------------------------------------------
export const SEARCHABLE_FIELDS = [
  "name",
  "description",
  "tags",
  "attributes",
  "variantOptions",
  "category",
  "subCategory",
  "price",
  "discount",
  "status",
];

// modifiedPaths: result of doc.modifiedPaths() or an array of changed top-level paths
export function shouldRefreshEmbedding(modifiedPaths = []) {
  return modifiedPaths.some((p) =>
    SEARCHABLE_FIELDS.some((f) => p === f || p.startsWith(`${f}.`))
  );
}

// Regenerate + persist a product's embedding and text fingerprint.
// silent=true (default) swallows failures so AI issues never break the request.
export async function refreshProductEmbedding(productId, { silent = true } = {}) {
  const run = async () => {
    const { product, text, hash } = await prepareProductEmbedding(productId);
    const embedding = await generateEmbedding({ text });
    await Product.updateOne(
      { _id: product._id },
      { $set: { aiEmbedding: embedding, aiEmbeddingHash: hash } }
    );
    return product;
  };

  if (silent) {
    return run().catch((err) =>
      console.error(`[AI] Embedding refresh failed for product ${productId}: ${err.message}`)
    );
  }
  return run();
}
