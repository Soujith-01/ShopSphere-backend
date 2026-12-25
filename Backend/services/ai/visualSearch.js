import { generateStructuredJSON, AIError } from "../../config/gemini.js";
import { ragSearchProducts } from "./ragSearch.js";

const VISUAL_SCHEMA = {
  type: "object",
  properties: {
    query: {
      type: "string",
      description:
        "Concise 2-5 word e-commerce search query describing the main product in the image (e.g. 'white running sneakers', 'wireless over-ear headphones').",
    },
    categoryHint: {
      type: "string",
      description: "Broad product category (e.g. 'Shoes', 'Headphones', 'Sofa', 'Clothing').",
    },
    keywords: {
      type: "array",
      items: { type: "string" },
      description: "Up to 5 descriptive keywords (color, material, type, style).",
    },
  },
  required: ["query"],
};

/**
 * Identify the product in an uploaded image via Gemini multimodal vision,
 * then run RAG semantic search against the real catalog.
 */
export async function visualSearchByImage({
  imageBuffer,
  mimeType = "image/jpeg",
  category,
  page = 1,
  limit = 12,
  deps = {},
}) {
  if (!imageBuffer || !Buffer.isBuffer(imageBuffer) || imageBuffer.length === 0) {
    throw new AIError("Image file is required", "AI_INVALID_RESPONSE");
  }

  const base64 = imageBuffer.toString("base64");
  const prompt = [
    "You identify products in customer-uploaded photos for an Indian e-commerce marketplace.",
    "Look at the main product in this image and generate a concise 2-5 word search query that a shopper would type to find similar products.",
    "Focus on product type, style, color, and material. Do NOT guess brand names unless clearly visible.",
  ].join("\n");

  const detected = await generateStructuredJSON({
    parts: [
      { inlineData: { mimeType: mimeType || "image/jpeg", data: base64 } },
      { text: prompt },
    ],
    schema: VISUAL_SCHEMA,
    deps,
  });

  const query = typeof detected?.query === "string" ? detected.query.trim() : "";
  if (!query) {
    throw new AIError("Could not identify a product in this image", "AI_INVALID_RESPONSE");
  }

  const ragFn = deps.ragSearchFn || ragSearchProducts;
  const result = await ragFn({
    query,
    filters: category ? { category } : {},
    page,
    limit,
    mode: "auto",
    deps,
  });

  return {
    ...result,
    detected: {
      query,
      categoryHint: detected.categoryHint || null,
      keywords: Array.isArray(detected.keywords) ? detected.keywords.slice(0, 5) : [],
    },
  };
}
