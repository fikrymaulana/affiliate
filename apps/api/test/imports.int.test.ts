import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createProviderRegistry, syncCapabilities } from '@autopilot/providers';
import { createHarness, type Harness } from './harness.js';

type Obj = Record<string, unknown>;
type Page = { items: Obj[]; nextCursor: string | null };
type Batch = Obj & { report: { rejected: { row: number; errors: string[] }[] } };

const PRODUCTS_CSV = [
  'external_product_id,title,price,commission_rate,source_url,observed_at',
  'sku-a,Rice Cooker,349000,0.08,https://seller.example.test/a,2026-12-10T08:00:00Z',
  'sku-b,"Spatula, silicone",25000.50,,https://seller.example.test/b,2026-12-10T08:00:00Z',
  'sku-c,Bad price,"189,000",0.1,https://seller.example.test/c,2026-12-10T08:00:00Z',
  'sku-d,No timestamp,10000,0.1,https://seller.example.test/d,',
  'sku-e,Too generous,10000,1.5,https://seller.example.test/e,2026-12-10T08:00:00Z',
].join('\n');

describe('owner imports (PostgreSQL)', () => {
  let h: Harness;

  beforeAll(async () => {
    h = await createHarness();
  });
  afterAll(async () => {
    await h.close();
  });

  const postCsv = (
    kind: string,
    csv: string,
    market = 'ID',
    role: 'owner' | 'reviewer' = 'owner',
  ) =>
    h.call<Batch>(role, 'POST', `/v1/imports?market=${market}&kind=${kind}&sourceName=export.csv`, {
      body: csv,
      contentType: 'text/csv',
    });

  describe('product CSV', () => {
    let batch: Batch;

    it('accepts valid rows and reports each invalid row with its reason', async () => {
      const res = await postCsv('products', PRODUCTS_CSV);
      expect(res.status).toBe(201);
      batch = res.body;
      expect(batch).toMatchObject({
        market: 'ID',
        kind: 'products',
        provider: 'manual',
        rowCount: 5,
        acceptedCount: 2,
        rejectedCount: 3,
      });
      const reasons = Object.fromEntries(
        batch.report.rejected.map((r) => [r.row, r.errors.join('; ')]),
      );
      expect(reasons[3]).toMatch(/price: must be a plain decimal/);
      expect(reasons[4]).toMatch(/observedAt/);
      expect(reasons[5]).toMatch(/commissionRate/);
    });

    it('records imported products with their evidence and leaves unknown values unknown', async () => {
      const products = await h.call<Page>('owner', 'GET', '/v1/products?market=ID');
      const byTitle: Record<string, Obj> = Object.fromEntries(
        products.body.items.map((p) => [String(p.title), p]),
      );
      expect(byTitle['Rice Cooker']).toMatchObject({
        provider: 'manual',
        currentPrice: '349000.00',
        commissionRate: 0.08,
      });
      expect(byTitle['Spatula, silicone']).toMatchObject({
        currentPrice: '25000.50',
        commissionRate: null,
      });
      expect((byTitle['Rice Cooker']?.latestObservation as Obj).evidenceType).toBe('owner_export');
      const { rows } = await h.db.pool.query(
        'SELECT 1 FROM product_observations WHERE import_batch_id = $1',
        [batch.id],
      );
      expect(rows).toHaveLength(2);
    });

    it('keeps the uploaded file as evidence', async () => {
      const { rows } = await h.db.pool.query<{ storage_key: string }>(
        'SELECT storage_key FROM import_batches WHERE id = $1',
        [batch.id],
      );
      const key = rows[0]?.storage_key ?? '';
      expect(key).toMatch(/^imports\/id\/products\/[a-f0-9]{64}\.csv$/);
      expect(await readFile(join(h.blobDir, key), 'utf8')).toBe(PRODUCTS_CSV);
    });

    it('returns the existing batch for an identical re-upload', async () => {
      const res = await postCsv('products', PRODUCTS_CSV);
      expect(res.status).toBe(200);
      expect(res.body.id).toBe(batch.id);
    });

    it('does not duplicate history when exports overlap', async () => {
      const overlapping = `${PRODUCTS_CSV.split('\n').slice(0, 3).join('\n')}\nsku-f,Kettle,150000,0.05,https://seller.example.test/f,2026-12-11T08:00:00Z`;
      const res = await postCsv('products', overlapping);
      expect(res.status).toBe(201);
      expect(res.body).toMatchObject({ acceptedCount: 3, rejectedCount: 0 });
      const { rows } = await h.db.pool.query<{ n: number }>(
        "SELECT count(*)::int AS n FROM product_observations o JOIN products p ON p.id = o.product_id WHERE p.external_product_id = 'sku-a'",
      );
      expect(rows[0]?.n).toBe(1);
    });

    it('derives a stable key from the product URL when there is no product ID', async () => {
      const csv =
        'title,product_url,source_url,observed_at\nLadle,https://seller.example.test/p/ladle#reviews,https://seller.example.test/p/ladle,2026-12-12T00:00:00Z';
      const again = csv.replace('#reviews', '').replace('2026-12-12', '2026-12-13');
      await postCsv('products', csv);
      await postCsv('products', again);
      const { rows } = await h.db.pool.query<{ external_product_id: string }>(
        "SELECT external_product_id FROM products WHERE title = 'Ladle'",
      );
      expect(rows).toHaveLength(1);
      expect(rows[0]?.external_product_id).toMatch(/^url:[a-f0-9]{24}$/);
    });

    it('rejects a file with unknown columns instead of ignoring them', async () => {
      const res = await postCsv('products', 'title,comission_rate\nx,0.1');
      expect(res.status).toBe(400);
      expect(res.body).toMatchObject({
        code: 'IMPORT_UNKNOWN_COLUMNS',
        details: { unknownColumns: ['comission_rate'] },
      });
    });

    it('rejects a currency from another market per row', async () => {
      const res = await postCsv(
        'products',
        'external_product_id,title,currency,source_url,observed_at\nsku-usd,Mug,USD,https://x.test/m,2026-12-12T00:00:00Z',
      );
      expect(res.body.report.rejected[0]?.errors[0]).toMatch(/does not match market ID/);
    });

    it('is owner-only and lists and fetches batches', async () => {
      expect((await postCsv('products', PRODUCTS_CSV, 'US', 'reviewer')).status).toBe(403);
      const list = await h.call<Page>(
        'operator_agent',
        'GET',
        '/v1/imports?market=ID&kind=products',
      );
      expect(list.body.items.length).toBeGreaterThanOrEqual(3);
      const one = await h.call('reviewer', 'GET', `/v1/imports/${batch.id as string}`);
      expect(one.body.id).toBe(batch.id);
    });
  });

  describe('JSON imports of analytics, orders, statements and costs', () => {
    let accountId: string;
    let publicationId: string;

    beforeAll(async () => {
      accountId = (
        await h.call('owner', 'POST', '/v1/accounts', {
          body: { market: 'ID', timezone: 'Asia/Jakarta' },
        })
      ).body.id as string;
      const { rows } = await h.db.pool.query<{ id: string }>(
        `WITH p AS (SELECT id, market_id FROM products WHERE external_product_id = 'sku-a'),
              c AS (INSERT INTO content_ideas (product_id, market_id, angle, language, hook, script)
                    SELECT id, market_id, 'gift', 'id-ID', 'h', 's' FROM p RETURNING id, market_id),
              v AS (INSERT INTO videos (content_idea_id, market_id, render_status, storage_key, sha256)
                    SELECT id, market_id, 'rendered', 'v.mp4', repeat('c', 64) FROM c RETURNING id, market_id)
         INSERT INTO publications (video_id, account_id, market_id, provider, idempotency_key)
         SELECT v.id, $1, v.market_id, 'tiktok', 'import-pub-1' FROM v RETURNING id`,
        [accountId],
      );
      publicationId = (rows[0] as { id: string }).id;
    });

    const postJson = (kind: string, rows: Obj[]) =>
      h.call<Batch>('owner', 'POST', `/v1/imports?market=ID&kind=${kind}&sourceName=export.json`, {
        body: { rows },
      });

    it('imports analytics snapshots', async () => {
      const res = await postJson('analytics', [
        {
          publicationId,
          metricWindow: 'lifetime',
          observedAt: '2026-12-14T00:00:00Z',
          views: 1500,
          productClicks: 42,
          currency: 'IDR',
          estimatedCommission: '56000',
        },
        {
          publicationId,
          metricWindow: 'lifetime',
          observedAt: '2026-12-15T00:00:00Z',
          views: '-3',
        },
      ]);
      expect(res.body).toMatchObject({ acceptedCount: 1, rejectedCount: 1 });
      const snapshots = await h.call<Page>(
        'owner',
        'GET',
        `/v1/analytics/snapshots?publicationId=${publicationId}`,
      );
      expect(snapshots.body.items[0]).toMatchObject({
        provider: 'manual',
        views: 1500,
        estimatedCommission: '56000.00',
      });
    });

    it('imports orders and rejects an account from another market', async () => {
      const usAccount = (
        await h.call('owner', 'POST', '/v1/accounts', {
          body: { market: 'US', timezone: 'America/Denver' },
        })
      ).body.id;
      const res = await postJson('orders', [
        {
          accountId,
          externalOrderId: 'o-1',
          orderStatus: 'completed',
          gmv: '349000',
          settledCommission: '27920',
          observedAt: '2026-12-14T00:00:00Z',
        },
        { accountId: usAccount, externalOrderId: 'o-2', observedAt: '2026-12-14T00:00:00Z' },
      ]);
      expect(res.body).toMatchObject({ acceptedCount: 1, rejectedCount: 1 });
      expect(res.body.report.rejected[0]?.errors[0]).toMatch(/belongs to market US/);
      const orders = await h.call<Page>('owner', 'GET', '/v1/analytics/orders?market=ID');
      expect(orders.body.items[0]).toMatchObject({
        externalOrderId: 'o-1',
        currency: 'IDR',
        settledCommission: '27920.00',
      });
    });

    it('imports commission statements and costs', async () => {
      const statements = await postJson('commission_statements', [
        {
          accountId,
          periodStart: '2026-11-01',
          periodEnd: '2026-11-30',
          status: 'settled',
          netCommission: '27920',
          observedAt: '2026-12-14T00:00:00Z',
        },
        {
          accountId,
          periodStart: '2026-11-30',
          periodEnd: '2026-11-01',
          observedAt: '2026-12-14T00:00:00Z',
        },
      ]);
      expect(statements.body).toMatchObject({ acceptedCount: 1, rejectedCount: 1 });

      const costs = await postJson('costs', [
        {
          category: 'software',
          description: 'Editor subscription',
          amount: '15.00',
          currency: 'USD',
          amountMarketCurrency: '243750',
          fxRate: 16250,
          periodStart: '2026-12-01',
          periodEnd: '2026-12-31',
        },
      ]);
      expect(costs.body).toMatchObject({ acceptedCount: 1 });
      const listed = await h.call<Page>('owner', 'GET', '/v1/costs?market=ID');
      expect(listed.body.items[0]).toMatchObject({
        currency: 'USD',
        amountMarketCurrency: '243750.00',
      });
    });

    it('rejects unknown JSON fields', async () => {
      const res = await postJson('orders', [
        { accountId, externalOrderId: 'x', observedAt: '2026-12-14T00:00:00Z', commision: '1' },
      ]);
      expect(res.status).toBe(400);
      expect(res.body.code).toBe('IMPORT_UNKNOWN_COLUMNS');
    });
  });

  describe('capability matrix', () => {
    it('shows declared, manual and mock capabilities after a sync', async () => {
      await syncCapabilities(
        h.db.pool,
        createProviderRegistry({ pool: h.db.pool, nodeEnv: 'test', mockProviders: true }),
      );
      const res = await h.call<Page>('operator_agent', 'GET', '/v1/capabilities?market=ID');
      const find = (provider: string, capability: string) =>
        res.body.items.find(
          (c) => c.provider === provider && c.capability === capability && c.accountId === null,
        );
      expect(find('tiktok', 'publish.product_association')).toMatchObject({
        status: 'not_supported',
        isMock: false,
      });
      const shopSearch = find('tiktok_shop', 'affiliate.product_search');
      expect(shopSearch?.status).toBe('unknown');
      expect(String(shopSearch?.evidenceUrl)).toContain('partner.tiktokshop.com');
      expect(find('manual', 'manual_import.products')).toMatchObject({
        status: 'available',
        isMock: false,
      });
      expect(find('mock', 'affiliate.product_search')).toMatchObject({
        status: 'available',
        isMock: true,
      });
    });
  });
});
