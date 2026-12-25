#!/usr/bin/env node
/**
 * Phase 1 backfill: create Product.aiEmbedding for existing products.
 *
 * - Embeds every product that has no embedding yet.
 * - Skips products whose searchable text did not change since the last
 *   embedding (checked with the aiEmbeddingHash fingerprint).
 * - Safe to run again at any time.
 *
 * Usage (from Backend/):
 *   node scripts/backfill-embeddings.js
 *   node scripts/backfill-embeddings.js --status=active
 *   node scripts/backfill-embeddings.js --limit=10
 *   node scripts/backfill-embeddings.js --force
 *
 * Options:
 *   --force           Re-embed every product, even if unchanged.
 *                     Use this after you change the embedding model.
 *   --status=<value>  Only products with this status (draft, pending, active,
 *                     inactive, rejected). Default: all products.
 *   --limit=<n>       Stop after n products (useful for a first test).
 *   --delay=<ms>      Wait between Gemini calls. Default: 150 ms.
 */
import "dotenv/config";
import mongoose from "mongoose";
import Product from "../models/Product.js";
import { connectDB } from "../config/db.js";
import { generateEmbedding, isGeminiConfigured, getGeminiConfig } from "../config/gemini.js";
import { prepareProductEmbedding } from "../services/ai/embedding.js";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function parseArgs(argv) {
  const opts = { force: false, status: "", limit: 0, delay: 150 };
  for (const arg of argv) {
    if (arg === "--force") opts.force = true;
    else if (arg.startsWith("--status=")) opts.status = arg.slice("--status=".length);
    else if (arg.startsWith("--limit=")) opts.limit = Math.max(0, Number(arg.slice("--limit=".length)) || 0);
    else if (arg.startsWith("--delay=")) opts.delay = Math.max(0, Number(arg.slice("--delay=".length)) || 0);
    else {
      console.error(`Unknown option: ${arg}`);
      process.exit(1);
    }
  }
  return opts;
}

const run = async () => {
  const opts = parseArgs(process.argv.slice(2));

  const uri = process.env.MONGODB_URI || process.env.DB_URL;
  if (!uri) {
    console.error("No MONGODB_URI / DB_URL found in Backend/.env — cannot connect.");
    process.exit(1);
  }
  if (!isGeminiConfigured()) {
    console.error("GEMINI_API_KEY is missing in Backend/.env — cannot create embeddings.");
    process.exit(1);
  }

  const { embeddingModel, embeddingDimensions } = getGeminiConfig();
  console.log(`Embedding model: ${embeddingModel}${embeddingDimensions ? ` (${embeddingDimensions} dims)` : ""}`);

  // connectDB adds DNS fallback (Atlas SRV lookups), IPv4, timers and retries.
  const connection = await connectDB({ maxRetries: 3, retryDelayMs: 1500 });
  if (!connection) {
    console.error("Could not connect to MongoDB — see the diagnostics above.");
    process.exit(1);
  }

  const filter = {};
  if (opts.status) filter.status = opts.status;

  const query = Product.find(filter).populate("category", "name");
  if (opts.limit) query.limit(opts.limit);

  const products = await query;
  console.log(`Found ${products.length} product(s)${opts.status ? ` with status "${opts.status}"` : ""}\n`);

  const stats = { embedded: 0, skipped: 0, failed: 0 };

  for (let i = 0; i < products.length; i++) {
    const product = products[i];
    const label = `[${i + 1}/${products.length}] ${product.name || product._id}`;
    try {
      const { text, hash } = await prepareProductEmbedding(product);
      const hasEmbedding = Array.isArray(product.aiEmbedding) && product.aiEmbedding.length > 0;

      if (!opts.force && hasEmbedding && product.aiEmbeddingHash === hash) {
        stats.skipped++;
        console.log(`${label} → skipped (unchanged)`);
        continue;
      }

      const embedding = await generateEmbedding({ text });
      await Product.updateOne(
        { _id: product._id },
        { $set: { aiEmbedding: embedding, aiEmbeddingHash: hash } }
      );
      stats.embedded++;
      console.log(`${label} → embedded (${embedding.length} dims)`);
    } catch (err) {
      stats.failed++;
      console.error(`${label} → FAILED: ${err.message}`);
    }

    if (opts.delay && i < products.length - 1) await sleep(opts.delay);
  }

  console.log("\nDone.");
  console.log(`  embedded: ${stats.embedded}`);
  console.log(`  skipped:  ${stats.skipped}`);
  console.log(`  failed:   ${stats.failed}`);

  await mongoose.disconnect();
  process.exit(stats.failed > 0 ? 1 : 0);
};

run().catch(async (err) => {
  console.error("Backfill failed:", err.message);
  await mongoose.disconnect().catch(() => {});
  process.exit(1);
});
