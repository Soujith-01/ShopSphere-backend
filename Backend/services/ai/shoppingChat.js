import { generateStructuredJSON, AIError } from "../../config/gemini.js";
import { searchProducts } from "./search.js";
import { parseNaturalQuery } from "./naturalSearch.js";
import { buildRagContext, applyRagRanking } from "./ragSearch.js";

// ---------------------------------------------------------------------------
// Conversational Shopping Assistant (Multi-turn RAG)
//
// Pipeline:
//   1. Parse the user's latest message (+ recent context) into search query
//      and structured filters (price range, brand) via parseNaturalQuery.
//   2. Retrieve real catalog products via semantic/cosine/keyword search.
//   3. Augment Gemini with conversation history + retrieved catalog context.
//   4. Return a grounded conversational reply + validated product matches.
// ---------------------------------------------------------------------------

const CHAT_SCHEMA = {
  type: "object",
  properties: {
    reply: {
      type: "string",
      description:
        "Helpful, concise 1-4 sentence conversational response grounded strictly in the retrieved products.",
    },
    matches: {
      type: "array",
      description: "Up to 6 most relevant product IDs from the retrieved catalog.",
      items: {
        type: "object",
        properties: {
          id: { type: "string", description: "Exact _id from the retrieved product list." },
          reason: { type: "string", description: "Brief reason why this product fits." },
        },
        required: ["id", "reason"],
      },
    },
  },
  required: ["reply", "matches"],
};

function buildHistorySummary(history = []) {
  if (!Array.isArray(history) || history.length === 0) return "";
  return history
    .filter((m) => m && typeof m.content === "string" && m.content.trim())
    .slice(-6)
    .map((m) => `${m.role === "assistant" ? "Assistant" : "Customer"}: ${m.content.trim()}`)
    .join("\n");
}

export async function shoppingAssistantChat({
  message,
  history = [],
  filters = {},
  limit = 8,
  deps = {},
}) {
  const trimmed = String(message ?? "").trim();
  if (!trimmed) {
    throw new AIError("Message is required", "AI_INVALID_RESPONSE");
  }

  const parseFn = deps.parseFn || parseNaturalQuery;
  const searchFn = deps.searchFn || searchProducts;

  // Step 1: Extract intent/filters from the latest message
  let parsed = { keywords: trimmed };
  try {
    parsed = await parseFn({ query: trimmed, deps });
  } catch {
    parsed = { keywords: trimmed };
  }

  const mergedFilters = { ...filters };
  if (parsed.brand && !mergedFilters.brand) mergedFilters.brand = parsed.brand;
  if (parsed.minPrice !== null && parsed.minPrice !== undefined && mergedFilters.minPrice === undefined) {
    mergedFilters.minPrice = parsed.minPrice;
  }
  if (parsed.maxPrice !== null && parsed.maxPrice !== undefined && mergedFilters.maxPrice === undefined) {
    mergedFilters.maxPrice = parsed.maxPrice;
  }

  const searchQuery = String(parsed.keywords || trimmed).trim();

  // Step 2: Retrieve candidate products
  const retrieval = await searchFn({
    query: searchQuery,
    filters: mergedFilters,
    page: 1,
    limit: Math.min(12, Math.max(4, Number(limit) || 8)),
    mode: "auto",
    sort: parsed.sort || "popular",
    deps,
  });

  let retrievedProducts = retrieval.products || [];
  let searchMode = retrieval.searchMode;

  // Broad catalog fallback when strict query/price returns 0 so the assistant
  // can still inspect real catalog items and give an accurate, helpful answer.
  if (retrievedProducts.length === 0 && !deps.searchFn) {
    const fallback = await searchFn({
      query: "",
      filters: filters.category ? { category: filters.category } : {},
      page: 1,
      limit: 12,
      mode: "keyword",
      sort: parsed.sort || "popular",
      deps,
    });
    retrievedProducts = fallback.products || [];
    searchMode = "catalog_fallback";
  }

  if (retrievedProducts.length === 0) {
    return {
      reply:
        "There are currently no active products in the catalog matching that request.",
      products: [],
      searchMode,
      parsedQuery: parsed,
    };
  }

  // Step 3: Augment prompt with conversation history + retrieved catalog docs
  const context = buildRagContext(retrievedProducts);
  const historyBlock = buildHistorySummary(history);

  const prompt = [
    "You are Eazy AI, a helpful shopping assistant for an Indian e-commerce marketplace.",
    "Answer the customer's message using ONLY the retrieved catalog products below.",
    "STRICT RULES:",
    "- Never invent products, prices (INR ₹), brands, or specifications not in the retrieved list.",
    "- Every `id` in `matches` MUST match an exact `id=...` from the retrieved products.",
    "- ONLY include products in `matches` that genuinely match what the customer asked for. If none of the retrieved products match (e.g. they asked for a phone and only furniture/tyres are listed), return `matches: []` and honestly explain what is or isn't available.",
    "- Keep `reply` concise (1-4 sentences), friendly, and specific.",
    "",
    ...(historyBlock ? ["Recent conversation:", historyBlock, ""] : []),
    `Customer's current message: "${trimmed}"`,
    "",
    "Retrieved catalog products:",
    context,
  ].join("\n");

  try {
    const out = await generateStructuredJSON({
      prompt,
      schema: CHAT_SCHEMA,
      deps,
    });

    const reply =
      typeof out?.reply === "string" && out.reply.trim()
        ? out.reply.trim()
        : `Here are the top ${retrievedProducts.length} products I found for you.`;

    const byId = new Map(retrievedProducts.map((p) => [String(p._id), p]));
    const matchedIds = Array.isArray(out?.matches) ? out.matches : [];
    const ranked = applyRagRanking(retrievedProducts, out)
      .filter((p) => matchedIds.some((m) => String(m?.id ?? "").trim() === String(p._id) && byId.has(String(p._id))))
      .slice(0, limit);

    return {
      reply,
      products: ranked,
      searchMode,
      parsedQuery: parsed,
    };
  } catch (err) {
    console.error(`[AI] Shopping chat generation failed (${err.code || err.message}) — returning retrieved products`);
    const fallbackProducts = searchMode === "catalog_fallback" ? [] : retrievedProducts.slice(0, limit);
    return {
      reply:
        fallbackProducts.length > 0
          ? `Here are ${fallbackProducts.length} matching products from our catalog.`
          : "I couldn't find any active products matching that right now. Try different keywords or browse our categories.",
      products: fallbackProducts,
      searchMode,
      parsedQuery: parsed,
    };
  }
}
