import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createHarness, type Harness } from './harness.js';

type Obj = Record<string, unknown>;
type Page = { items: Obj[]; nextCursor: string | null };

describe('configuration API (PostgreSQL)', () => {
  let h: Harness;
  beforeAll(async () => {
    h = await createHarness();
  });
  afterAll(async () => {
    await h.close();
  });

  describe('markets', () => {
    it('lists the seeded markets', async () => {
      const res = await h.call<Page>('operator_agent', 'GET', '/v1/markets');
      expect(res.status).toBe(200);
      expect(res.body.items.map((m) => [m.code, m.currency, m.locale])).toEqual([
        ['ID', 'IDR', 'id-ID'],
        ['US', 'USD', 'en-US'],
      ]);
    });

    it('only the owner can change a market, and the change is audited', async () => {
      expect(
        (
          await h.call('reviewer', 'PATCH', '/v1/markets/US', {
            body: { timezone: 'America/Chicago' },
          })
        ).status,
      ).toBe(403);
      const res = await h.call('owner', 'PATCH', '/v1/markets/US', {
        body: { timezone: 'America/Chicago' },
      });
      expect(res.status).toBe(200);
      expect(res.body.timezone).toBe('America/Chicago');
      const audit = await h.call<Page>('owner', 'GET', '/v1/audit-logs?resourceType=market');
      expect(audit.body.items[0]).toMatchObject({
        action: 'market.updated',
        actorType: 'owner',
        market: 'US',
      });
    });

    it('rejects an invalid timezone', async () => {
      const res = await h.call('owner', 'PATCH', '/v1/markets/US', {
        body: { timezone: 'Mars/Olympus' },
      });
      expect(res.status).toBe(400);
      expect(res.body.code).toBe('VALIDATION_FAILED');
    });
  });

  describe('idempotency', () => {
    it('requires an Idempotency-Key on writes', async () => {
      const res = await h.call('owner', 'POST', '/v1/accounts', {
        body: { market: 'ID', timezone: 'Asia/Jakarta' },
        idempotencyKey: null,
      });
      expect(res.status).toBe(400);
      expect(res.body.code).toBe('IDEMPOTENCY_KEY_REQUIRED');
    });

    it('replays the stored response for a repeated request', async () => {
      const body = { market: 'ID', timezone: 'Asia/Jakarta', displayName: 'replay' };
      const first = await h.call('owner', 'POST', '/v1/accounts', {
        body,
        idempotencyKey: 'create-account-1',
      });
      const second = await h.call('owner', 'POST', '/v1/accounts', {
        body,
        idempotencyKey: 'create-account-1',
      });
      expect(first.status).toBe(201);
      expect(second.status).toBe(201);
      expect(second.headers['idempotent-replayed']).toBe('true');
      expect(second.body.id).toBe(first.body.id);
      const { rows } = await h.db.pool.query(
        "SELECT 1 FROM accounts WHERE display_name = 'replay'",
      );
      expect(rows).toHaveLength(1);
    });

    it('rejects reuse of a key for a different request', async () => {
      await h.call('owner', 'POST', '/v1/accounts', {
        body: { market: 'ID', timezone: 'Asia/Jakarta' },
        idempotencyKey: 'create-account-2',
      });
      const res = await h.call('owner', 'POST', '/v1/accounts', {
        body: { market: 'US', timezone: 'America/Denver' },
        idempotencyKey: 'create-account-2',
      });
      expect(res.status).toBe(409);
      expect(res.body.code).toBe('IDEMPOTENCY_KEY_REUSED');
    });

    it('also replays error responses, so a retry cannot change the outcome', async () => {
      const body = { market: 'ID', timezone: 'Not/AZone' };
      const first = await h.call('owner', 'POST', '/v1/accounts', {
        body,
        idempotencyKey: 'bad-account-1',
      });
      const second = await h.call('owner', 'POST', '/v1/accounts', {
        body,
        idempotencyKey: 'bad-account-1',
      });
      expect([first.status, second.status]).toEqual([400, 400]);
      expect(second.headers['idempotent-replayed']).toBe('true');
    });
  });

  describe('accounts', () => {
    let accountId: string;

    it('creates accounts with publishing disabled', async () => {
      const res = await h.call('owner', 'POST', '/v1/accounts', {
        body: { market: 'US', timezone: 'America/Los_Angeles', displayName: 'US creator' },
      });
      expect(res.status).toBe(201);
      expect(res.body).toMatchObject({
        market: 'US',
        publishingMode: 'disabled',
        authorizationStatus: 'not_connected',
        version: 1,
      });
      accountId = res.body.id as string;
    });

    it('denies writes to non-owners, including operator_agent', async () => {
      for (const role of ['reviewer', 'automation', 'operator_agent'] as const) {
        const res = await h.call(role, 'POST', '/v1/accounts', {
          body: { market: 'ID', timezone: 'Asia/Jakarta' },
        });
        expect(res.status, role).toBe(403);
      }
    });

    it('paginates without overlap', async () => {
      const first = await h.call<Page>('owner', 'GET', '/v1/accounts?limit=2');
      expect(first.body.items).toHaveLength(2);
      expect(first.body.nextCursor).toEqual(expect.any(String));
      const second = await h.call<Page>(
        'owner',
        'GET',
        `/v1/accounts?limit=2&cursor=${first.body.nextCursor}`,
      );
      const ids = [...first.body.items, ...second.body.items].map((a) => a.id);
      expect(new Set(ids).size).toBe(ids.length);
    });

    it('rejects a malformed cursor', async () => {
      const res = await h.call('owner', 'GET', '/v1/accounts?cursor=garbage');
      expect(res.status).toBe(400);
      expect(res.body.code).toBe('INVALID_CURSOR');
    });

    it('uses optimistic concurrency on updates', async () => {
      const ok = await h.call('owner', 'PATCH', `/v1/accounts/${accountId}`, {
        body: { version: 1, displayName: 'renamed' },
      });
      expect(ok.body).toMatchObject({ displayName: 'renamed', version: 2 });
      const stale = await h.call('owner', 'PATCH', `/v1/accounts/${accountId}`, {
        body: { version: 1, displayName: 'lost update' },
      });
      expect(stale.status).toBe(409);
      expect(stale.body.code).toBe('VERSION_CONFLICT');
    });

    it('requires explicit confirmation for direct mode and audits mode changes', async () => {
      const unconfirmed = await h.call(
        'owner',
        'PUT',
        `/v1/accounts/${accountId}/publishing-mode`,
        {
          body: { mode: 'direct', reason: 'test', version: 2 },
        },
      );
      expect(unconfirmed.status).toBe(400);
      expect(unconfirmed.body.code).toBe('DIRECT_MODE_NOT_CONFIRMED');

      const draft = await h.call('owner', 'PUT', `/v1/accounts/${accountId}/publishing-mode`, {
        body: { mode: 'draft', reason: 'scope verified', version: 2 },
      });
      expect(draft.body).toMatchObject({ publishingMode: 'draft', version: 3 });
      const audit = await h.call<Page>('reviewer', 'GET', `/v1/audit-logs?resourceId=${accountId}`);
      expect(audit.body.items[0]?.action).toBe('account.publishing_mode_changed');
      expect(audit.body.items[0]?.details).toMatchObject({
        from: 'disabled',
        to: 'draft',
        reason: 'scope verified',
      });
    });

    it('returns 404 for an unknown account', async () => {
      const res = await h.call('owner', 'GET', '/v1/accounts/00000000-0000-4000-8000-000000000000');
      expect(res.status).toBe(404);
    });
  });

  describe('niches', () => {
    it('lists seeded niches with their rationale', async () => {
      const res = await h.call<Page>('automation', 'GET', '/v1/niches');
      expect(res.body.items).toHaveLength(6);
      expect(res.body.items.every((n) => typeof n.rationale === 'string')).toBe(true);
    });

    it('records who proposed a niche and rejects duplicates', async () => {
      const body = { name: 'Pet Care', rationale: 'Requested by owner' };
      const created = await h.call('reviewer', 'POST', '/v1/niches', { body });
      expect(created.body).toMatchObject({
        proposedBy: 'reviewer-test',
        policyRisk: 'normal',
        status: 'active',
      });
      const duplicate = await h.call('reviewer', 'POST', '/v1/niches', { body });
      expect(duplicate.status).toBe(409);
      expect(duplicate.body.code).toBe('DUPLICATE');
    });
  });

  describe('control switches', () => {
    it('lists the seeded safe defaults', async () => {
      const res = await h.call<Page>('operator_agent', 'GET', '/v1/controls');
      expect(res.body.items.map((s) => [s.scope, s.market, s.publishingEnabled])).toEqual([
        ['global', null, false],
        ['market', 'ID', false],
        ['market', 'US', false],
      ]);
    });

    it('updates with the current version and audits the before/after state', async () => {
      const list = await h.call<Page>('owner', 'GET', '/v1/controls');
      const idSwitch = list.body.items.find((s) => s.market === 'ID') as Obj;
      const missingVersion = await h.call('owner', 'PUT', '/v1/controls', {
        body: { scope: 'market', market: 'ID', jobsEnabled: false, reason: 'maintenance' },
      });
      expect(missingVersion.body.code).toBe('VERSION_REQUIRED');
      const res = await h.call('owner', 'PUT', '/v1/controls', {
        body: {
          scope: 'market',
          market: 'ID',
          jobsEnabled: false,
          reason: 'maintenance',
          version: idSwitch.version,
        },
      });
      expect(res.body).toMatchObject({
        jobsEnabled: false,
        publishingEnabled: false,
        updatedBy: 'owner-test',
      });
      const audit = await h.call<Page>(
        'owner',
        'GET',
        '/v1/audit-logs?resourceType=control_switch',
      );
      expect(audit.body.items[0]?.details).toMatchObject({
        before: { jobsEnabled: true },
        after: { jobsEnabled: false },
        reason: 'maintenance',
      });
    });

    it('rejects an invalid scope shape', async () => {
      const res = await h.call('owner', 'PUT', '/v1/controls', {
        body: { scope: 'global', market: 'ID', reason: 'bad' },
      });
      expect(res.status).toBe(400);
    });
  });

  describe('audit log access', () => {
    it('is limited to owner and reviewer', async () => {
      expect((await h.call('automation', 'GET', '/v1/audit-logs')).status).toBe(403);
      expect((await h.call('operator_agent', 'GET', '/v1/audit-logs')).status).toBe(403);
    });
  });
});
