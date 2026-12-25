import mongoose from "mongoose";

// Stock/price the app last reconciled with the seller's Google Sheet, keyed by
// variant id. Lets the importer tell a deliberate sheet edit apart from a stale
// row that a purchase has already overtaken (see services/sheetConflicts.js).
const variantBaselineSchema = new mongoose.Schema(
  {
    stock: { type: Number, default: null },
    price: { type: Number, default: null },
  },
  { _id: false }
);

const productSchema = new mongoose.Schema(
  {
    // Ownership
    seller: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Seller",
      required: true,
    },
    store: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Store",
      required: true,
    },

    // Basic info
    name: { type: String, required: true, trim: true },
    slug: { type: String, required: true, unique: true, lowercase: true },
    description: { type: String, default: "" },

    // AI-generated content
    aiDescription: { type: String, default: "" },
    aiSellingPoints: [{ type: String }],
    aiEmbedding: [{ type: Number }], // For semantic search
    // SHA-256 of the text that produced aiEmbedding. Lets the backfill script
    // skip products whose searchable text did not change.
    aiEmbeddingHash: { type: String, default: "" },

    // Pricing & Inventory
    price: { type: Number, required: true, min: 0 },
    stock: {
      type: Number,
      required: true,
      min: 0,
      default: 0,
      validate: {
        validator: Number.isInteger,
        message: "{VALUE} is not an integer value for stock",
      },
    },

    // Discount
    discount: {
      type: { type: String, enum: ["percentage", "flat"], default: null },
      value: { type: Number, default: 0 },
      validFrom: { type: Date, default: null },
      validTo: { type: Date, default: null },
    },

    // Media
    images: [
      {
        url: { type: String, required: true },
        // Empty for images that aren't Cloudinary uploads (e.g. a URL the
        // seller typed into their Google Sheet).
        publicId: { type: String, default: "" },
        alt: { type: String, default: "" },
        sortOrder: { type: Number, default: 0 },
      },
    ],

    // Categories
    category: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Category",
      required: true,
    },
    subCategory: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Category",
      default: null,
    },
    tags: [{ type: String, trim: true }],

    // Custom attributes (based on category template)
    attributes: [
      {
        name: { type: String, required: true },
        value: { type: String, required: true },
      },
    ],

    // Variants (size, color, etc.)
    hasVariants: { type: Boolean, default: false },
    variantOptions: [
      {
        name: { type: String, required: true }, // e.g., "Size", "Color"
        values: [{ type: String }], // e.g., ["S","M","L"] or ["Red","Blue"]
      },
    ],

    // Shipping
    shipping: {
      weight: { type: Number, default: 0 }, // in grams
      dimensions: {
        length: { type: Number, default: 0 },
        width: { type: Number, default: 0 },
        height: { type: Number, default: 0 },
      },
      freeShipping: { type: Boolean, default: false },
      shippingCost: { type: Number, default: 0 },
    },

    // Stats (denormalized)
    stats: {
      totalSold: { type: Number, default: 0 },
      totalRevenue: { type: Number, default: 0 },
      avgRating: { type: Number, default: 0 },
      totalReviews: { type: Number, default: 0 },
      totalViews: { type: Number, default: 0 },
      totalWishlisted: { type: Number, default: 0 },
    },

    // Google Sheets reconciliation snapshot (see services/sheetConflicts.js).
    // `null` means "never reconciled", which keeps earlier products behaving
    // exactly as before — the sheet stays authoritative until the first sync.
    sheetSync: {
      stock: { type: Number, default: null },
      price: { type: Number, default: null },
      variants: { type: Map, of: variantBaselineSchema, default: undefined },
      // Hash of the row's non-stock/price columns as last synced in either
      // direction. A row whose hash still matches was not edited by the seller,
      // so it must not overwrite an app edit whose sheet push failed.
      rowHash: { type: String, default: "" },
      syncedAt: { type: Date, default: null },
    },

    // Status
    status: {
      type: String,
      enum: ["draft", "pending", "active", "inactive", "rejected"],
      default: "draft",
    },
    rejectionReason: { type: String, default: "" },
    publishedAt: { type: Date, default: null },
    isFeatured: { type: Boolean, default: false },
  },
  { timestamps: true }
);

// Indexes for search and filtering
productSchema.index({ name: "text", description: "text", tags: "text" });
// (slug index is auto-created by unique: true)
productSchema.index({ seller: 1 });
productSchema.index({ store: 1 });
productSchema.index({ category: 1 });
productSchema.index({ status: 1 });
productSchema.index({ price: 1 });
productSchema.index({ "stats.avgRating": -1 });
productSchema.index({ "stats.totalSold": -1 });
productSchema.index({ createdAt: -1 });

const Product = mongoose.model("Product", productSchema);
export default Product;
