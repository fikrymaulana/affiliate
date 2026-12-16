import { createHash } from 'node:crypto';
import { z } from 'zod';
import {
  Availability,
  CostCategory,
  OrderStatus,
  type ImportKind,
  type MarketCode,
} from '@autopilot/contracts';
import {
  keyset,
  sortKey,
  SqlFilter,
  toPage,
  withTransaction,
  type KeysetRow,
  type Page,
  type PageRequest,
  type Pool,
  type Queryable,
} from '@autopilot/database';
import { isAppError } from '@autopilot/observability';
import type { BlobStore } from '@autopilot/storage';
import { recordAudit } from './audit.js';
import { csvToRecords, normalizeHeader, parseCsv, RowProblem } from './csv.js';
import { recordObservation, type CatalogSettings } from './products.js';
import {
  ingestSnapshot,
  recordCommissionStatement,
  recordCost,
  recordOrder,
} from './publishing.js';
import {
  findMarket,
  invalid,
  isoRequired,
  notFound,
  type DomainContext,
  type MarketRef,
} from './shared.js';

/** Provider name for owner-supplied data. */
export const MANUAL_PROVIDER = 'manual';
export const MAX_IMPORT_ROWS = 5_000;

// ---- row schemas: CSV cells arrive as strings; JSON rows may use native types ------------------

const blankToUndefined = (value: unknown) =>
  value === '' || value === null || (typeof value === 'string' && value.trim() === '')
    ? undefined
    : value;
const opt = <T extends z.ZodType>(schema: T) => z.preprocess(blankToUndefined, schema.optional());
const req = <T extends z.ZodType>(schema: T) => z.preprocess(blankToUndefined, schema);

const text = z.string().trim().min(1);
const decimal = z.preprocess(
  (v) => (typeof v === 'number' ? String(v) : v),
  z
    .string()
    .trim()
    .regex(/^\d+(\.\d{1,2})?$/, 'must be a plain decimal like 1234.50 (no thousands separators)'),
);
const count = z.coerce.number().int().min(0);
const rate = z.coerce.number().min(0).max(1);
const timestamp = z.iso.datetime({ offset: true });
const date = z.iso.date();
const uuid = z.uuid();
const currency = z
  .string()
  .trim()
  .regex(/^[A-Z]{3}$/);

const ProductRow = z.object({
  externalProductId: opt(text.max(255)),
  title: req(text),
  description: opt(text),
  sellerName: opt(text),
  productUrl: opt(z.url()),
  imageUrl: opt(z.url()),
  currency: opt(currency),
  price: opt(decimal),
  commissionRate: opt(rate),
  commissionFixed: opt(decimal),
  availability: opt(Availability),
  rating: opt(z.coerce.number().min(0).max(5)),
  reviewCount: opt(count),
  salesIndicator: opt(text),
  sourceUrl: req(z.url()),
  evidenceType: opt(text.max(60)),
  observedAt: req(timestamp),
  nicheId: opt(uuid),
});

const AnalyticsRow = z.object({
  publicationId: req(uuid),
  metricWindow: req(text.max(80)),
  attributionWindow: opt(text.max(80)),
  observedAt: req(timestamp),
  providerUpdatedAt: opt(timestamp),
  views: opt(count),
  likes: opt(count),
  comments: opt(count),
  shares: opt(count),
  watchTimeSeconds: opt(z.coerce.number().min(0)),
  completionRate: opt(rate),
  productClicks: opt(count),
  attributedOrders: opt(count),
  currency: opt(currency),
  attributedRevenue: opt(decimal),
  estimatedCommission: opt(decimal),
  settledCommission: opt(decimal),
  sourceRef: opt(text),
});

const OrderRow = z.object({
  accountId: req(uuid),
  externalOrderId: req(text.max(255)),
  orderStatus: opt(OrderStatus),
  currency: opt(currency),
  productId: opt(uuid),
  affiliateLinkId: opt(uuid),
  publicationId: opt(uuid),
  quantity: opt(count),
  gmv: opt(decimal),
  estimatedCommission: opt(decimal),
  settledCommission: opt(decimal),
  attributionWindow: opt(text.max(80)),
  orderedAt: opt(timestamp),
  settledAt: opt(timestamp),
  observedAt: req(timestamp),
});

const StatementRow = z
  .object({
    accountId: req(uuid),
    externalStatementId: opt(text.max(255)),
    periodStart: req(date),
    periodEnd: req(date),
    status: opt(z.enum(['estimated', 'pending', 'settled', 'paid', 'unknown'])),
    currency: opt(currency),
    grossCommission: opt(decimal),
    adjustments: opt(
      z.preprocess(
        (v) => (typeof v === 'number' ? String(v) : v),
        z.string().regex(/^-?\d+(\.\d{1,2})?$/),
      ),
    ),
    netCommission: opt(decimal),
    observedAt: req(timestamp),
  })
  .refine((row) => row.periodEnd >= row.periodStart, {
    message: 'periodEnd must not precede periodStart',
  });

const CostRow = z
  .object({
    category: req(CostCategory),
    description: req(text),
    amount: req(decimal),
    currency: req(currency),
    amountMarketCurrency: opt(decimal),
    fxRate: opt(z.coerce.number().positive()),
    fxSource: opt(text),
    periodStart: req(date),
    periodEnd: req(date),
    reference: opt(text),
  })
  .refine((row) => (row.amountMarketCurrency === undefined) === (row.fxRate === undefined), {
    message: 'amountMarketCurrency and fxRate must be provided together',
  });

const ROW_SCHEMAS: Record<ImportKind, z.ZodObject> = {
  products: ProductRow,
  analytics: AnalyticsRow,
  orders: OrderRow,
  commission_statements: StatementRow,
  costs: CostRow,
};

/** The column names accepted for each kind (camelCase, snake_case or spaced). */
const columnsOf = (kind: ImportKind): readonly string[] => Object.keys(ROW_SCHEMAS[kind].shape);
export const IMPORT_COLUMNS: Record<ImportKind, readonly string[]> = {
  products: columnsOf('products'),
  analytics: columnsOf('analytics'),
  orders: columnsOf('orders'),
  commission_statements: columnsOf('commission_statements'),
  costs: columnsOf('costs'),
};

// ---- validating and applying one row ----------------------------------------------------------

interface RowContext {
  ctx: DomainContext;
  market: MarketRef;
  batchId: string;
}

/** Validates one record and records it; returns the row's errors (empty when it was recorded). */
type RowHandler = (record: Record<string, unknown>, row: RowContext) => Promise<string[]>;

function handler<S extends z.ZodType>(
  schema: S,
  apply: (row: z.output<S>, context: RowContext) => Promise<unknown>,
): RowHandler {
  return async (record, context) => {
    const parsed = schema.safeParse(record);
    if (!parsed.success) {
      return parsed.error.issues.map(
        (issue) => `${issue.path.join('.') || 'row'}: ${issue.message}`,
      );
    }
    try {
      await apply(parsed.data, context);
      return [];
    } catch (error) {
      return [rowError(error)];
    }
  };
}

/** A stable product key for exports that have no product ID: a hash of the product URL. */
function productKey(row: z.infer<typeof ProductRow>): string {
  if (row.externalProductId) return row.externalProductId;
  if (!row.productUrl) throw invalid('ROW_INVALID', 'externalProductId or productUrl is required');
  const url = new URL(row.productUrl);
  url.hash = '';
  return `url:${createHash('sha256').update(url.toString()).digest('hex').slice(0, 24)}`;
}

function rowHandlers(catalog: CatalogSettings): Record<ImportKind, RowHandler> {
  return {
    products: handler(ProductRow, (row, { ctx, market, batchId }) =>
      recordObservation(
        ctx,
        catalog,
        {
          ...row,
          market: market.code,
          provider: MANUAL_PROVIDER,
          externalProductId: productKey(row),
          currency: row.currency ?? market.currency,
          evidenceType: row.evidenceType ?? 'owner_export',
        },
        { importBatchId: batchId },
      ),
    ),
    analytics: handler(AnalyticsRow, async (row, { ctx, market, batchId }) => {
      const { rows } = await (ctx.pool as Queryable).query<{ market: MarketCode }>(
        'SELECT m.code AS market FROM publications p JOIN markets m ON m.id = p.market_id WHERE p.id = $1',
        [row.publicationId],
      );
      if (rows[0] && rows[0].market !== market.code) {
        throw invalid('MARKET_MISMATCH', `publication belongs to market ${rows[0].market}`);
      }
      return ingestSnapshot(ctx, { ...row, provider: MANUAL_PROVIDER }, { importBatchId: batchId });
    }),
    orders: handler(OrderRow, (row, { ctx, market, batchId }) =>
      recordOrder(
        ctx,
        market.code,
        {
          ...row,
          provider: MANUAL_PROVIDER,
          orderStatus: row.orderStatus ?? 'unknown',
          currency: row.currency ?? market.currency,
        },
        { importBatchId: batchId },
      ),
    ),
    commission_statements: handler(StatementRow, (row, { ctx, market, batchId }) =>
      recordCommissionStatement(
        ctx,
        market.code,
        {
          ...row,
          provider: MANUAL_PROVIDER,
          status: row.status ?? 'unknown',
          currency: row.currency ?? market.currency,
        },
        { importBatchId: batchId },
      ),
    ),
    costs: handler(CostRow, (row, { ctx, market, batchId }) =>
      recordCost(
        ctx,
        { ...row, market: market.code, source: 'manual' },
        { importBatchId: batchId },
      ),
    ),
  };
}

/** A failed row's reason, without SQL or internal detail. */
function rowError(error: unknown): string {
  if (isAppError(error)) return error.message;
  if (error instanceof Error && 'code' in error && typeof error.code === 'string') {
    if (error.code === '23505') return 'duplicate of an existing record';
    if (error.code === '23503')
      return 'references a record that does not exist or belongs to another market';
    if (error.code === '23514')
      return error.message.startsWith('currency') ? error.message : 'violates a data constraint';
  }
  throw error;
}

// ---- import batches --------------------------------------------------------------------------

interface BatchRow extends KeysetRow {
  market: MarketCode;
  provider: string;
  kind: ImportKind;
  source_name: string;
  sha256: string;
  row_count: number;
  accepted_count: number;
  rejected_count: number;
  report: { rejected?: { row: number; errors: string[] }[] };
  created_by: string | null;
  created_at: Date;
}

const toBatch = (r: BatchRow) => ({
  id: r.id,
  market: r.market,
  provider: r.provider,
  kind: r.kind,
  sourceName: r.source_name,
  sha256: r.sha256,
  rowCount: r.row_count,
  acceptedCount: r.accepted_count,
  rejectedCount: r.rejected_count,
  report: r.report,
  createdBy: r.created_by,
  createdAt: isoRequired(r.created_at),
});
export type ImportBatchView = ReturnType<typeof toBatch>;

const BATCH_KEYSET = { sort: 'b.created_at', sortType: 'timestamptz', id: 'b.id' } as const;
const BATCH_SELECT = `SELECT b.*, m.code AS market, ${sortKey(BATCH_KEYSET)} FROM import_batches b JOIN markets m ON m.id = b.market_id`;

export async function listImports(
  db: Queryable,
  query: { market?: MarketCode | undefined; kind?: ImportKind | undefined },
  page: PageRequest,
): Promise<Page<ImportBatchView>> {
  const filter = new SqlFilter()
    .whereIf(query.market, 'm.code = ?')
    .whereIf(query.kind, 'b.kind = ?');
  const tail = keyset(filter, page, BATCH_KEYSET);
  const { rows } = await db.query<BatchRow>(
    `${BATCH_SELECT} ${filter.toSql()} ${tail}`,
    filter.params,
  );
  return toPage(rows, page, toBatch);
}

export async function getImport(db: Queryable, id: string): Promise<ImportBatchView> {
  const { rows } = await db.query<BatchRow>(`${BATCH_SELECT} WHERE b.id = $1`, [id]);
  if (!rows[0]) throw notFound('Import batch');
  return toBatch(rows[0]);
}

export interface ImportRequest {
  market: MarketCode;
  kind: ImportKind;
  sourceName: string;
  /** CSV text, or JSON rows. */
  body: string | { rows: unknown[] };
}

async function existingBatch(db: Queryable, marketId: string, kind: ImportKind, sha256: string) {
  const { rows } = await db.query<BatchRow>(
    `${BATCH_SELECT} WHERE b.market_id = $1 AND b.kind = $2 AND b.sha256 = $3`,
    [marketId, kind, sha256],
  );
  return rows[0] ? toBatch(rows[0]) : null;
}

/**
 * Imports owner-supplied data for one market as a single transaction. Each row is validated and
 * applied in its own savepoint: a bad row is rolled back and reported, never silently dropped.
 * The original file is kept as evidence. Re-uploading identical content returns the first batch.
 */
export async function importData(
  ctx: DomainContext & { pool: Pool },
  deps: { blobs: BlobStore; catalog: CatalogSettings },
  request: ImportRequest,
): Promise<{ batch: ImportBatchView; created: boolean }> {
  const isCsv = typeof request.body === 'string';
  let records: (Record<string, unknown> | RowProblem)[];
  let content: Buffer;
  if (typeof request.body === 'string') {
    const { records: parsed, unknownColumns } = csvToRecords(
      parseCsv(request.body),
      IMPORT_COLUMNS[request.kind],
    );
    if (unknownColumns.length) {
      throw invalid(
        'IMPORT_UNKNOWN_COLUMNS',
        `Unknown columns for ${request.kind}: ${unknownColumns.join(', ')}.`,
        {
          unknownColumns,
          acceptedColumns: IMPORT_COLUMNS[request.kind],
        },
      );
    }
    records = parsed;
    content = Buffer.from(request.body, 'utf8');
  } else {
    const allowed = new Map(
      IMPORT_COLUMNS[request.kind].map((field) => [normalizeHeader(field), field]),
    );
    const unknown = new Set<string>();
    records = request.body.rows.map((row) => {
      if (!row || typeof row !== 'object' || Array.isArray(row)) {
        return new RowProblem('each row must be an object');
      }
      return Object.fromEntries(
        Object.entries(row).flatMap(([key, value]) => {
          const field = allowed.get(normalizeHeader(key));
          if (!field) unknown.add(key);
          return field ? [[field, value]] : [];
        }),
      );
    });
    if (unknown.size) {
      throw invalid(
        'IMPORT_UNKNOWN_COLUMNS',
        `Unknown fields for ${request.kind}: ${[...unknown].join(', ')}.`,
        {
          unknownColumns: [...unknown],
          acceptedColumns: IMPORT_COLUMNS[request.kind],
        },
      );
    }
    content = Buffer.from(JSON.stringify(request.body.rows), 'utf8');
  }
  if (records.length === 0) throw invalid('IMPORT_EMPTY', 'The import contains no data rows.');
  if (records.length > MAX_IMPORT_ROWS) {
    throw invalid('IMPORT_TOO_LARGE', `An import may contain at most ${MAX_IMPORT_ROWS} rows.`);
  }

  const market = await findMarket(ctx.pool, request.market);
  const sha256 = createHash('sha256').update(content).digest('hex');
  const previous = await existingBatch(ctx.pool, market.id, request.kind, sha256);
  if (previous) return { batch: previous, created: false };

  const blob = await deps.blobs.put(
    `imports/${market.code.toLowerCase()}/${request.kind.replace('_', '-')}`,
    content,
    isCsv ? 'csv' : 'json',
  );
  const handle = rowHandlers(deps.catalog)[request.kind];

  try {
    return await withTransaction(ctx.pool, async (tx) => {
      const { rows: inserted } = await tx.query<{ id: string }>(
        `INSERT INTO import_batches (market_id, provider, kind, source_name, sha256, storage_key, row_count, created_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING id`,
        [
          market.id,
          MANUAL_PROVIDER,
          request.kind,
          request.sourceName,
          sha256,
          blob.key,
          records.length,
          ctx.actor.name,
        ],
      );
      const batchId = (inserted[0] as { id: string }).id;
      const rowContext: RowContext = { ctx: { ...ctx, pool: tx }, market, batchId };
      const rejected: { row: number; errors: string[] }[] = [];

      for (const [index, record] of records.entries()) {
        const row = index + 1;
        const errors =
          record instanceof RowProblem ? [record.error] : await handle(record, rowContext);
        if (errors.length) rejected.push({ row, errors });
      }

      await tx.query(
        'UPDATE import_batches SET accepted_count = $2, rejected_count = $3, report = $4 WHERE id = $1',
        [batchId, records.length - rejected.length, rejected.length, { rejected }],
      );
      await recordAudit(tx, ctx, {
        action: 'import.completed',
        resourceType: 'import_batch',
        resourceId: batchId,
        marketId: market.id,
        details: {
          kind: request.kind,
          sourceName: request.sourceName,
          rows: records.length,
          rejected: rejected.length,
          storageKey: blob.key,
        },
      });
      const { rows: created } = await tx.query<BatchRow>(`${BATCH_SELECT} WHERE b.id = $1`, [
        batchId,
      ]);
      return { batch: toBatch(created[0] as BatchRow), created: true };
    });
  } catch (error) {
    // A concurrent upload of the same file won the race; return its batch.
    if (error instanceof Error && 'code' in error && error.code === '23505') {
      const winner = await existingBatch(ctx.pool, market.id, request.kind, sha256);
      if (winner) return { batch: winner, created: false };
    }
    throw error;
  }
}
