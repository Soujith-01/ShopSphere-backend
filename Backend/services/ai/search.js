import Product from "../../models/Product.js";
import Variant from "../../models/Variant.js";
import Category from "../../models/Category.js";
import { generateQueryEmbedding } from "./embedding.js";
import { AIError } from "../../config/gemini.js";

const VECTOR_INDEX_NAME = process.env.ATLAS_VECTOR_INDEX_NAME || "product_embedding_index";
const POPULATE = [
  { path: "category", select: "name slug" },
  { path: "store", select: "name slug logo" },
];

const escapeRegex = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// Build the Mongo filter from query params (shared by vector + keyword search).
export async function buildProductFilters({
  category,
  subCategory,
  seller,
  store,
  brand,
  minPrice,
  maxPrice,
  rating,
  availability,
} = {}) {
  const filter = { status: "active" };

  if (category) filter.category = category;
  if (subCategory) filter.subCategory = subCategory;
  if (seller) filter.seller = seller;
  if (store) filter.store = store;

  if (brand) {
    filter.attributes = {
      $elemMatch: {
        name: { $regex: "^brand$", $options: "i" },
        value: { $regex: escapeRegex(brand), $options: "i" },
      },
    };
  }

  if (minPrice !== undefined && minPrice !== "") filter.price = { ...(filter.price || {}), $gte: Number(minPrice) };
  if (maxPrice !== undefined && maxPrice !== "") filter.price = { ...(filter.price || {}), $lte: Number(maxPrice) };

  if (rating) filter["stats.avgRating"] = { $gte: Number(rating) };

  if (availability === "in_stock") {
    const variantProductIds = await Variant.distinct("product", { stock: { $gt: 0 } });
    filter.$or = [{ hasVariants: false }, { _id: { $in: variantProductIds } }];
  }

  return filter;
}

const normalizePagination = (page, limit) => ({
  page: Math.max(1, Number(page) || 1),
  limit: Math.min(100, Math.max(1, Number(limit) || 20)),
});

// Fetch populated docs while preserving vector-search order
const fetchOrderedDocs = async (ids) => {
  if (!ids.length) return [];
  const docs = await Product.find({ _id: { $in: ids } })
    .populate(POPULATE)
    .lean();
  const map = new Map(docs.map((d) => [String(d._id), d]));
  return ids
    .map((id) => map.get(String(id)))
    .filter(Boolean)
    .map((d) => {
      delete d.aiEmbedding;
      return d;
    });
};

// Pure cosine similarity helper for in-process vector fallback
export function cosineSimilarity(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length === 0 || a.length !== b.length) {
    return 0;
  }
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i++) {
    const va = a[i];
    const vb = b[i];
    dot += va * vb;
    normA += va * va;
    normB += vb * vb;
  }
  const denom = Math.sqrt(normA) * Math.sqrt(normB);
  return denom > 0 ? dot / denom : 0;
}

// In-process cosine similarity search when Atlas $vectorSearch is unavailable
async function cosineSearch({ queryVector, vectorFilter, pageNum, limitNum }) {
  const candidates = await Product.find(vectorFilter)
    .select("_id aiEmbedding")
    .limit(2000)
    .lean();

  if (candidates.length === 0) return null;

  const scored = candidates
    .map((doc) => ({
      _id: doc._id,
      score: cosineSimilarity(queryVector, doc.aiEmbedding),
    }))
    .filter((item) => item.score > 0)
    .sort((a, b) => b.score - a.score);

  const total = scored.length;
  const start = (pageNum - 1) * limitNum;
  const ids = scored.slice(start, start + limitNum).map((item) => item._id);
  const products = await fetchOrderedDocs(ids);

  return {
    products,
    pagination: { page: pageNum, limit: limitNum, total, pages: Math.ceil(total / limitNum) },
    searchMode: "cosine",
  };
}

// ---------------------------------------------------------------------------
// Semantic search (MongoDB Atlas Vector Search on aiEmbedding)
// ---------------------------------------------------------------------------
export async function semanticSearch({ query, filters = {}, page = 1, limit = 20, deps = {} }) {
  const { page: pageNum, limit: limitNum } = normalizePagination(page, limit);

  const queryVector = await generateQueryEmbedding(query, deps);
  if (!Array.isArray(queryVector) || queryVector.length === 0) {
    throw new AIError("Failed to embed search query", "AI_INVALID_RESPONSE");
  }

  const mongoFilter = await buildProductFilters(filters);
  // Only docs with an embedding can match; status filter keeps the catalog clean.
  const vectorFilter = { ...mongoFilter, aiEmbedding: { $exists: true, $ne: [] } };

  // Pre-filtered candidates. Scaled for later pages (skip/limit happen after).
  const numCandidates = Math.min(10000, Math.max(limitNum * (pageNum + 1) * 20, 200));

  const vectorStage = {
    $vectorSearch: {
      index: VECTOR_INDEX_NAME,
      path: "aiEmbedding",
      queryVector,
      numCandidates,
      limit: numCandidates,
    },
  };

  try {
    const [vectorIds, totalResult] = await Promise.all([
      Product.aggregate([
        vectorStage,
        { $match: vectorFilter },
        { $project: { _id: 1 } },
        { $skip: (pageNum - 1) * limitNum },
        { $limit: limitNum },
      ]),
      Product.aggregate([vectorStage, { $match: vectorFilter }, { $count: "total" }]),
    ]);

    const ids = vectorIds.map((d) => d._id);
    const products = await fetchOrderedDocs(ids);
    const total = totalResult[0]?.total ?? products.length;

    return {
      products,
      pagination: { page: pageNum, limit: limitNum, total, pages: Math.ceil(total / limitNum) },
      searchMode: "vector",
    };
  } catch (atlasErr) {
    // Atlas $vectorSearch unavailable (e.g. local MongoDB or missing index):
    // try in-process cosine similarity over stored embeddings before keyword fallback.
    const cosineResult = await cosineSearch({ queryVector, vectorFilter, pageNum, limitNum });
    if (cosineResult) return cosineResult;
    throw atlasErr;
  }
}

const STOP_WORDS = new Set([
  "a", "an", "the", "and", "or", "for", "with", "without", "in", "on", "at", "to", "of",
  "under", "below", "above", "over", "between", "from", "upto", "up",
  "budget", "friendly", "cheap", "cheapest", "affordable", "best", "good", "top", "nice",
  "show", "me", "find", "search", "looking", "need", "want", "buy", "get", "please", "product", "products",
]);

const SYNONYMS = {
  phone: ["phone", "mobile", "smartphone", "cellphone"],
  phones: ["phone", "mobile", "smartphone", "cellphone"],
  mobile: ["mobile", "phone", "smartphone"],
  mobiles: ["mobile", "phone", "smartphone"],
  laptop: ["laptop", "notebook", "computer"],
  laptops: ["laptop", "notebook", "computer"],
  earbuds: ["earbuds", "earphones", "headphones", "audio", "tws"],
  earphones: ["earphones", "earbuds", "headphones", "audio"],
  headphones: ["headphones", "earphones", "earbuds", "audio", "headset"],
  tv: ["tv", "television", "smart tv"],
  tvs: ["tv", "television", "smart tv"],
  shoe: ["shoe", "shoes", "sneaker", "sneakers", "footwear"],
  shoes: ["shoes", "shoe", "sneaker", "sneakers", "footwear"],
};

export function extractSearchTokens(query) {
  const words = String(query ?? "")
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, " ")
    .split(/\s+/)
    .filter((w) => w.length >= 2 && !STOP_WORDS.has(w));

  const expanded = new Set();
  for (const w of words) {
    expanded.add(w);
    if (SYNONYMS[w]) {
      for (const syn of SYNONYMS[w]) expanded.add(syn);
    }
  }
  return Array.from(expanded);
}

const resolveSortOption = (sort) => {
  switch (sort) {
    case "price_asc":
      return { price: 1 };
    case "price_desc":
      return { price: -1 };
    case "rating":
      return { "stats.avgRating": -1 };
    case "newest":
      return { createdAt: -1 };
    case "popular":
    default:
      return { "stats.totalSold": -1, createdAt: -1 };
  }
};

// ---------------------------------------------------------------------------
// Keyword fallback (the existing normal product search + tokenized regex/category fallback)
// ---------------------------------------------------------------------------
export async function keywordSearch({ query, filters = {}, page = 1, limit = 20, sort = "popular" }) {
  const { page: pageNum, limit: limitNum } = normalizePagination(page, limit);
  const baseFilter = await buildProductFilters(filters);
  const sortOption = resolveSortOption(sort);
  const filter = query ? { $and: [{ $text: { $search: query } }, baseFilter] } : baseFilter;

  let [products, total] = await Promise.all([
    Product.find(filter)
      .sort(sortOption)
      .skip((pageNum - 1) * limitNum)
      .limit(limitNum)
      .populate(POPULATE)
      .lean(),
    Product.countDocuments(filter),
  ]);

  // If strict $text search missed (e.g. "budget friendly phone" or category-only match),
  // fall back to tokenized regex + synonym + Category name matching.
  if (total === 0 && query) {
    const tokens = extractSearchTokens(query);
    if (tokens.length > 0) {
      const pattern = tokens.map(escapeRegex).join("|");
      const rx = new RegExp(pattern, "i");
      const matchingCats = await Category.find({
        isActive: true,
        $or: [{ name: rx }, { slug: rx }],
      })
        .select("_id")
        .lean();
      const catIds = matchingCats.map((c) => c._id);

      const orClauses = [
        { name: rx },
        { description: rx },
        { tags: rx },
        { "attributes.value": rx },
      ];
      if (catIds.length > 0) {
        orClauses.push({ category: { $in: catIds } }, { subCategory: { $in: catIds } });
      }

      const regexFilter = { $and: [{ $or: orClauses }, baseFilter] };
      [products, total] = await Promise.all([
        Product.find(regexFilter)
          .sort(sortOption)
          .skip((pageNum - 1) * limitNum)
          .limit(limitNum)
          .populate(POPULATE)
          .lean(),
        Product.countDocuments(regexFilter),
      ]);
    }
  }

  return {
    products,
    pagination: { page: pageNum, limit: limitNum, total, pages: Math.ceil(total / limitNum) },
    searchMode: "keyword",
  };
}

// ---------------------------------------------------------------------------
// Entry point: vector search first, graceful fallback to keyword search.
// AI/vector failures (no key, no index, timeout) must never break the API.
// ---------------------------------------------------------------------------
export async function searchProducts({
  query,
  filters = {},
  page = 1,
  limit = 20,
  mode = "auto",
  sort = "popular",
  deps = {},
}) {
  try {
    if (mode === "keyword") {
      return await keywordSearch({ query, filters, page, limit, sort });
    }
    return await semanticSearch({ query, filters, page, limit, deps });
  } catch (err) {
    if (mode === "vector" && err instanceof AIError) {
      // Explicit vector mode: still degrade gracefully instead of 500ing.
      console.error(`[AI] Semantic search failed (${err.code}): ${err.message} — falling back to keyword`);
    }
    return keywordSearch({ query, filters, page, limit, sort });
  }
}