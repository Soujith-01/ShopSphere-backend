import { generateStructuredJSON } from "../../config/gemini.js";
import { searchProducts } from "./search.js";

// ---------------------------------------------------------------------------
// RAG (Retrieval-Augmented Generation) for semantic product search.
//
// Pipeline:
//   1. Retrieve candidate products via semantic vector search (with cosine &
//      keyword fallbacks in searchProducts).
//   2. Augment a Gemini prompt with ONLY the retrieved catalog documents.
//   3. Generate a grounded summary answer + re-ranked product matches with
//      per-item relevance reasons. Never invents products or facts.
// ---------------------------------------------------------------------------

const RAG_SCHEMA = {
  type: "object",
  properties: {
    answer: {
      type: "string",
      description:
        "A concise 1-3 sentence shopping summary answering the user's query based strictly on the retrieved products.",
    },
    matches: {
      type: "array",
      description: "Retrieved product IDs ordered by relevance to the query.",
      items: {
        type: "object",
        properties: {
          id: { type: "string", description: "Exact product _id from the context." },
          reason: {
            type: "string",
            description: "Short 1-sentence reason why this product fits the user's search.",
          },
        },
        required: ["id", "reason"],
      },
    },
  },
  required: ["answer", "matches"],
};

const MAX_CONTEXT_PRODUCTS = 12;

/**
 * Format retrieved products into a compact, grounded context block for Gemini.
 */
export function buildRagContext(products = []) {
  return products
    .slice(0, MAX_CONTEXT_PRODUCTS)
    .map((p, idx) => {
      const id = String(p._id ?? "");
      const category = typeof p.category === "object" ? p.category?.name : p.category;
      const attrs = Array.isArray(p.attributes)
        ? p.attributes.map((a) => `${a.name}: ${a.value}`).join(", ")
        : "";
      const sellingPoints = Array.isArray(p.aiSellingPoints)
        ? p.aiSellingPoints.slice(0, 4).join("; ")
        : "";
      const tags = Array.isArray(p.tags) ? p.tags.slice(0, 6).join(", ") : "";
      const desc = typeof p.description === "string" ? p.description.trim().slice(0, 220) : "";

      const lines = [
        `[${idx + 1}] id=${id} | name="${p.name || ""}" | price=₹${p.price ?? 0}`,
      ];
      if (category) lines.push(`    category=${category}`);
      if (p.stats?.avgRating) lines.push(`    rating=${p.stats.avgRating} (${p.stats.totalSold || 0} sold)`);
      if (attrs) lines.push(`    attributes=${attrs}`);
      if (sellingPoints) lines.push(`    highlights=${sellingPoints}`);
      if (tags) lines.push(`    tags=${tags}`);
      if (desc) lines.push(`    description=${desc}`);
      return lines.join("\n");
    })
    .join("\n\n");
}

/**
 * Re-order retrieved products using the RAG output's ranked `matches`,
 * discarding any hallucinated IDs and preserving unmatched retrieved items.
 */
export function applyRagRanking(products = [], ragOutput = null) {
  if (!Array.isArray(products) || products.length === 0) return [];
  if (!ragOutput || !Array.isArray(ragOutput.matches)) return products;

  const byId = new Map(products.map((p) => [String(p._id), p]));
  const seen = new Set();
  const ranked = [];

  for (const m of ragOutput.matches) {
    const id = String(m?.id ?? "").trim();
    if (!id || seen.has(id) || !byId.has(id)) continue;
    seen.add(id);
    const doc = byId.get(id);
    const reason = typeof m.reason === "string" ? m.reason.trim() : "";
    ranked.push(reason ? { ...doc, ragReason: reason } : doc);
  }

  // Append any remaining retrieved products that the model didn't list
  for (const p of products) {
    const id = String(p._id);
    if (!seen.has(id)) ranked.push(p);
  }

  return ranked;
}

/**
 * Execute RAG semantic search: retrieve -> augment -> generate -> rank.
 * Gracefully degrades to plain retrieval results if generation fails.
 */
export async function ragSearchProducts({
  query,
  filters = {},
  page = 1,
  limit = 20,
  mode = "auto",
  deps = {},
}) {
  const searchFn = deps.searchFn || searchProducts;
  const retrieval = await searchFn({ query, filters, page, limit, mode, deps });
  const retrievedProducts = retrieval.products || [];

  if (retrievedProducts.length === 0) {
    return {
      ...retrieval,
      rag: null,
    };
  }

  const context = buildRagContext(retrievedProducts);
  const prompt = [
    "You are an AI shopping assistant for an Indian e-commerce store.",
    "A customer ran a semantic product search. Use ONLY the retrieved catalog products below to answer.",
    "STRICT RULES:",
    "- Never invent products, prices, brands, or features not present in the retrieved products.",
    "- Every id in `matches` MUST be copied verbatim from `id=...` in the retrieved list.",
    "- Order `matches` from most relevant to least relevant for the customer's query (include up to 8 best matches).",
    "- Keep `answer` concise (1-3 sentences), helpful, and grounded in the retrieved products (mentioning INR prices or key attributes if helpful).",
    "",
    `Customer query: "${String(query ?? "").trim()}"`,
    "",
    "Retrieved products:",
    context,
  ].join("\n");

  try {
    const ragOutput = await generateStructuredJSON({
      prompt,
      schema: RAG_SCHEMA,
      deps,
    });

    const answer = typeof ragOutput?.answer === "string" ? ragOutput.answer.trim() : "";
    const rankedProducts = applyRagRanking(retrievedProducts, ragOutput);
    const matchedCount = rankedProducts.filter((p) => Boolean(p.ragReason)).length;

    return {
      products: rankedProducts,
      pagination: retrieval.pagination,
      searchMode: retrieval.searchMode,
      rag: answer
        ? {
            answer,
            matchedCount,
          }
        : null,
    };
  } catch (err) {
    console.error(
      `[AI] RAG generation failed (${err.code || err.message}) — returning retrieved results without summary`
    );
    return {
      ...retrieval,
      rag: null,
    };
  }
}
