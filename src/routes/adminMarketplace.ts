import { Router, Request, Response } from 'express';
import { and, asc, desc, eq, ne, sql } from 'drizzle-orm';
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

const titleSchema = z.string().trim().min(1, 'title is required').max(200);

const createItemSchema = z.object({
  title: titleSchema,
  price: priceSchema,
  compareAtPrice: priceSchema.nullable().optional(),
  imageUrl: imageUrlSchema,
  productUrl: productUrlSchema,
});

// soldOut / pinned / position have dedicated endpoints, so .strict() rejects them here.
const updateItemSchema = z
  .object({
    title: titleSchema,
    price: priceSchema,
    compareAtPrice: priceSchema.nullable(),
    imageUrl: imageUrlSchema,
    productUrl: productUrlSchema,
  })
  .partial()
  .strict()
  .refine((o) => Object.keys(o).length > 0, { message: 'provide at least one field to update' });

const reorderSchema = z
  .object({ ids: z.array(z.number().int().positive()).min(1).max(1000) })
  .refine((b) => new Set(b.ids).size === b.ids.length, { message: 'ids must be unique' });

const soldOutSchema = z.object({ soldOut: z.boolean() });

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

function parseId(req: Request): number | null {
  const id = Number(req.params.id);
  return Number.isInteger(id) && id > 0 ? id : null;
}

// Canonical ordering — identical to GET /api/marketplace/feed (sold-out wins over pinned).
// No LIMIT: the Hub needs the full set to build a valid reorder.
function listInFeedOrder() {
  return db
    .select()
    .from(marketplaceItems)
    .orderBy(asc(marketplaceItems.soldOut), desc(marketplaceItems.pinned), asc(marketplaceItems.position), asc(marketplaceItems.id));
}

// Drizzle wraps pg errors; the pg code/constraint sit on err.cause.
function isUniqueViolation(err: unknown, constraint: string): boolean {
  let current: unknown = err;
  for (let depth = 0; depth < 4 && current && typeof current === 'object'; depth++) {
    const e = current as { code?: unknown; constraint?: unknown; cause?: unknown };
    if (e.code === '23505' && e.constraint === constraint) return true;
    current = e.cause;
  }
  return false;
}

// Route order matters: literal paths (/reorder) are registered before /:id.

// ── GET / — list (feed order, includes sold-out and pinned) ─────────────────
router.get('/', async (_req: Request, res: Response): Promise<void> => {
  try {
    const rows = await listInFeedOrder();
    res.json({ items: rows.map(toAdminItem) });
  } catch (err) {
    sendDbError(res, err, 'list marketplace items failed');
  }
});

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

// ── PUT /reorder — rewrite positions from the full current id list ──────────
router.put('/reorder', async (req: Request, res: Response): Promise<void> => {
  const parse = reorderSchema.safeParse(req.body);
  if (!parse.success) {
    res.status(400).json({ error: parse.error.errors[0].message });
    return;
  }
  const { ids } = parse.data;

  try {
    const result = await db.transaction(async (tx) => {
      const current = await tx.select({ id: marketplaceItems.id }).from(marketplaceItems);
      const currentIds = new Set(current.map((r) => r.id));
      if (currentIds.size !== ids.length || ids.some((id) => !currentIds.has(id))) {
        return 'conflict' as const;
      }
      const now = new Date();
      for (const [index, id] of ids.entries()) {
        await tx
          .update(marketplaceItems)
          .set({ position: index, updatedAt: now })
          .where(eq(marketplaceItems.id, id));
      }
      return 'ok' as const;
    });

    if (result === 'conflict') {
      res.status(409).json({ error: 'item list changed, reload and retry' });
      return;
    }
    const rows = await listInFeedOrder();
    res.json({ ok: true, items: rows.map(toAdminItem) });
  } catch (err) {
    sendDbError(res, err, 'reorder marketplace items failed');
  }
});

// ── PATCH /:id — edit content fields ────────────────────────────────────────
router.patch('/:id', async (req: Request, res: Response): Promise<void> => {
  const id = parseId(req);
  if (id === null) {
    res.status(400).json({ error: 'invalid id' });
    return;
  }
  const parse = updateItemSchema.safeParse(req.body);
  if (!parse.success) {
    res.status(400).json({ error: parse.error.errors[0].message });
    return;
  }
  const { title, price, compareAtPrice, imageUrl, productUrl } = parse.data;

  try {
    const [row] = await db
      .update(marketplaceItems)
      .set({
        ...(title !== undefined ? { title } : {}),
        ...(price !== undefined ? { price: String(price) } : {}),
        ...(compareAtPrice !== undefined
          ? { compareAtPrice: compareAtPrice === null ? null : String(compareAtPrice) }
          : {}),
        ...(imageUrl !== undefined ? { imageUrl } : {}),
        ...(productUrl !== undefined ? { productUrl } : {}),
        updatedAt: new Date(),
      })
      .where(eq(marketplaceItems.id, id))
      .returning();

    if (!row) {
      res.status(404).json({ error: 'item not found' });
      return;
    }
    res.json({ ok: true, item: toAdminItem(row) });
  } catch (err) {
    sendDbError(res, err, 'update marketplace item failed');
  }
});

// ── POST /:id/pin — pin one item, unpinning any other (single transaction) ──
router.post('/:id/pin', async (req: Request, res: Response): Promise<void> => {
  const id = parseId(req);
  if (id === null) {
    res.status(400).json({ error: 'invalid id' });
    return;
  }

  try {
    const row = await db.transaction(async (tx) => {
      const [target] = await tx
        .select({ id: marketplaceItems.id })
        .from(marketplaceItems)
        .where(eq(marketplaceItems.id, id));
      if (!target) return null;

      const now = new Date();
      // Unpin the others FIRST, or the partial unique index rejects the pin mid-transaction.
      await tx
        .update(marketplaceItems)
        .set({ pinned: false, updatedAt: now })
        .where(and(eq(marketplaceItems.pinned, true), ne(marketplaceItems.id, id)));

      const [pinned] = await tx
        .update(marketplaceItems)
        .set({ pinned: true, updatedAt: now })
        .where(eq(marketplaceItems.id, id))
        .returning();
      return pinned ?? null;
    });

    if (!row) {
      res.status(404).json({ error: 'item not found' });
      return;
    }
    res.json({ ok: true, item: toAdminItem(row) });
  } catch (err) {
    if (isUniqueViolation(err, 'marketplace_items_one_pinned_uq')) {
      res.status(409).json({ error: 'another item was pinned at the same time, reload and retry' });
      return;
    }
    sendDbError(res, err, 'pin marketplace item failed');
  }
});

// ── POST /:id/unpin ─────────────────────────────────────────────────────────
router.post('/:id/unpin', async (req: Request, res: Response): Promise<void> => {
  const id = parseId(req);
  if (id === null) {
    res.status(400).json({ error: 'invalid id' });
    return;
  }

  try {
    const [row] = await db
      .update(marketplaceItems)
      .set({ pinned: false, updatedAt: new Date() })
      .where(eq(marketplaceItems.id, id))
      .returning();

    if (!row) {
      res.status(404).json({ error: 'item not found' });
      return;
    }
    res.json({ ok: true, item: toAdminItem(row) });
  } catch (err) {
    sendDbError(res, err, 'unpin marketplace item failed');
  }
});

// ── POST /:id/sold-out — reversible toggle ──────────────────────────────────
router.post('/:id/sold-out', async (req: Request, res: Response): Promise<void> => {
  const id = parseId(req);
  if (id === null) {
    res.status(400).json({ error: 'invalid id' });
    return;
  }
  const parse = soldOutSchema.safeParse(req.body);
  if (!parse.success) {
    res.status(400).json({ error: parse.error.errors[0].message });
    return;
  }

  try {
    const [row] = await db
      .update(marketplaceItems)
      .set({ soldOut: parse.data.soldOut, updatedAt: new Date() })
      .where(eq(marketplaceItems.id, id))
      .returning();

    if (!row) {
      res.status(404).json({ error: 'item not found' });
      return;
    }
    res.json({ ok: true, item: toAdminItem(row) });
  } catch (err) {
    sendDbError(res, err, 'sold-out marketplace item failed');
  }
});

// ── DELETE /:id — hard delete ───────────────────────────────────────────────
router.delete('/:id', async (req: Request, res: Response): Promise<void> => {
  const id = parseId(req);
  if (id === null) {
    res.status(400).json({ error: 'invalid id' });
    return;
  }

  try {
    const rows = await db
      .delete(marketplaceItems)
      .where(eq(marketplaceItems.id, id))
      .returning({ id: marketplaceItems.id });

    if (rows.length === 0) {
      res.status(404).json({ error: 'item not found' });
      return;
    }
    res.json({ ok: true });
  } catch (err) {
    sendDbError(res, err, 'delete marketplace item failed');
  }
});

export default router;
