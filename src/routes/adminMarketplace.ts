import { Router, Request, Response } from 'express';
import { sql } from 'drizzle-orm';
import { z } from 'zod';
import { db } from '../db';
import { marketplaceItems } from '../db/schema';
import {
  normalizeEtsyUrl,
  normalizeHttpsUrl,
  MARKETPLACE_URL_MAX_LENGTH,
} from '../lib/marketplaceUrls';
import { isMissingRelationError } from '../utils/linkClickStats';
import logger from '../lib/logger';

// Admin CRUD for TribeLife marketplace items (Phase 43).
//
// This router is mounted INSIDE routes/admin.ts, after its `router.use(requireAdmin)`
// gate, so every route here inherits the x-admin-key check (401 bad/missing key,
// 503 when ADMIN_API_KEY is unset). It implements no auth of its own — never mount
// it elsewhere (e.g. server.ts), that would bypass the gate.
const log = logger.child({ module: 'admin-marketplace' });
const router = Router();

// ── Schemas ─────────────────────────────────────────────────────────────────
const priceSchema = z
  .number()
  .finite()
  .positive()
  .max(99999.99)
  .refine((v) => Math.abs(v * 100 - Math.round(v * 100)) < 1e-6, {
    message: 'price must have at most 2 decimals',
  });

const imageUrlSchema = z
  .string()
  .trim()
  .max(MARKETPLACE_URL_MAX_LENGTH)
  .transform((s, ctx) => {
    const normalized = normalizeHttpsUrl(s);
    if (normalized === null) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'imageUrl must be an https URL' });
      return z.NEVER;
    }
    return normalized;
  });

const productUrlSchema = z
  .string()
  .trim()
  .max(MARKETPLACE_URL_MAX_LENGTH)
  .transform((s, ctx) => {
    const normalized = normalizeEtsyUrl(s);
    if (normalized === null) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message:
          'productUrl must be a full https etsy.com listing URL (etsy.me short links are not accepted)',
      });
      return z.NEVER;
    }
    return normalized;
  });

const createItemSchema = z.object({
  title: z.string().trim().min(1, 'title is required').max(200),
  price: priceSchema,
  compareAtPrice: priceSchema.nullable().optional(),
  imageUrl: imageUrlSchema,
  productUrl: productUrlSchema,
});

// ── Helpers ─────────────────────────────────────────────────────────────────
function toAdminItem(row: typeof marketplaceItems.$inferSelect) {
  return {
    id: row.id,
    title: row.title,
    // node-pg returns numeric as a string — coerce so the { price: number } contract holds.
    price: Number(row.price),
    compareAtPrice: row.compareAtPrice == null ? null : Number(row.compareAtPrice),
    imageUrl: row.imageUrl,
    productUrl: row.productUrl,
    soldOut: row.soldOut,
    pinned: row.pinned,
    position: row.position,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

function sendDbError(res: Response, err: unknown, context: string): void {
  if (isMissingRelationError(err, 'marketplace_items')) {
    res.status(503).json({ error: 'marketplace not ready (migration 0047 not applied)' });
    return;
  }
  log.error({ err }, context);
  res.status(500).json({ error: 'internal error' });
}

// ── POST / — create (lands at the top of the list) ──────────────────────────
router.post('/', async (req: Request, res: Response): Promise<void> => {
  const parse = createItemSchema.safeParse(req.body);
  if (!parse.success) {
    res.status(400).json({ error: parse.error.errors[0].message });
    return;
  }
  const { title, price, compareAtPrice, imageUrl, productUrl } = parse.data;

  try {
    // MIN(position) - 1 computed inside the INSERT: no read-then-write gap.
    // The fragment interpolates only Drizzle table/column objects, never request data.
    const [row] = await db
      .insert(marketplaceItems)
      .values({
        title,
        price: String(price),
        compareAtPrice: compareAtPrice == null ? null : String(compareAtPrice),
        imageUrl,
        productUrl,
        position: sql`COALESCE((SELECT MIN(${marketplaceItems.position}) FROM ${marketplaceItems}), 1) - 1`,
      })
      .returning();

    res.status(201).json({ ok: true, item: toAdminItem(row) });
  } catch (err) {
    sendDbError(res, err, 'create marketplace item failed');
  }
});

export default router;
