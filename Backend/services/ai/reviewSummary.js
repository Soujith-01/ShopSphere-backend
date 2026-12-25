import Review from "../../models/Review.js";
import { generateStructuredJSON } from "../../config/gemini.js";

const SUMMARY_SCHEMA = {
  type: "object",
  properties: {
    summary: {
      type: "string",
      description: "A concise 1-3 sentence overview of customer sentiment.",
    },
    pros: {
      type: "array",
      items: { type: "string" },
      description: "Up to 4 short bullet points of commonly praised aspects.",
    },
    cons: {
      type: "array",
      items: { type: "string" },
      description: "Up to 4 short bullet points of commonly mentioned drawbacks (empty if none).",
    },
  },
  required: ["summary", "pros", "cons"],
};

const SUMMARY_CACHE = new Map();
const CACHE_TTL_MS = 15 * 60 * 1000;

export function buildReviewSummaryPrompt(reviews = []) {
  const lines = reviews.map((r, i) => {
    const parts = [`[${i + 1}] ${r.rating}/5`];
    if (r.title) parts.push(`"${String(r.title).trim()}"`);
    if (r.comment) parts.push(String(r.comment).trim().slice(0, 300));
    return parts.join(" — ");
  });

  return [
    "You summarize verified customer product reviews for an e-commerce store.",
    "STRICT RULES:",
    "- Base your summary, pros, and cons ONLY on what customers actually wrote below.",
    "- Never invent features, complaints, or facts not present in the reviews.",
    "- Keep `summary` to 1-3 sentences, and `pros`/`cons` to at most 4 short phrases each.",
    "",
    "Customer reviews:",
    lines.join("\n"),
  ].join("\n");
}

export async function summarizeProductReviews({ productId, deps = {} }) {
  const fetchReviews =
    deps.fetchReviewsFn ||
    (async (id) =>
      Review.find({ product: id, isApproved: true })
        .sort({ helpfulCount: -1, createdAt: -1 })
        .limit(30)
        .select("rating title comment")
        .lean());

  const reviews = await fetchReviews(productId);
  const reviewCount = reviews.length;

  const textReviews = reviews.filter(
    (r) => (r.title && r.title.trim()) || (r.comment && r.comment.trim())
  );

  if (reviewCount < 2 || textReviews.length === 0) {
    return { summary: null, pros: [], cons: [], reviewCount };
  }

  const cacheKey = `${productId}:${reviewCount}`;
  const cached = SUMMARY_CACHE.get(cacheKey);
  if (!deps.client && cached && Date.now() - cached.at < CACHE_TTL_MS) {
    return cached.value;
  }

  try {
    const out = await generateStructuredJSON({
      prompt: buildReviewSummaryPrompt(textReviews),
      schema: SUMMARY_SCHEMA,
      deps,
    });

    const value = {
      summary: typeof out?.summary === "string" ? out.summary.trim() : null,
      pros: Array.isArray(out?.pros)
        ? out.pros.filter((s) => typeof s === "string" && s.trim()).slice(0, 4)
        : [],
      cons: Array.isArray(out?.cons)
        ? out.cons.filter((s) => typeof s === "string" && s.trim()).slice(0, 4)
        : [],
      reviewCount,
    };

    if (!deps.client && value.summary) {
      if (SUMMARY_CACHE.size >= 200) {
        SUMMARY_CACHE.delete(SUMMARY_CACHE.keys().next().value);
      }
      SUMMARY_CACHE.set(cacheKey, { value, at: Date.now() });
    }

    return value;
  } catch (err) {
    console.error(`[AI] Review summary failed (${err.code || err.message})`);
    return { summary: null, pros: [], cons: [], reviewCount };
  }
}
