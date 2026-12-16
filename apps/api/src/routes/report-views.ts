import type { FastifyInstance, FastifyReply } from 'fastify';
import type { Pool } from '@autopilot/database';
import * as domain from '@autopilot/domain';
import { isAppError } from '@autopilot/observability';
import { renderReportPage } from '../report-page.js';
import { verifyReportLink, type ReportLinkSettings } from '../report-links.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The page needs only inline styles: no scripts, frames, forms or external loads. */
const HEADERS = {
  'content-type': 'text/html; charset=utf-8',
  'cache-control': 'private, no-store',
  'content-security-policy':
    "default-src 'none'; style-src 'unsafe-inline'; img-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  'referrer-policy': 'no-referrer',
  'x-content-type-options': 'nosniff',
  'x-robots-tag': 'noindex, nofollow',
};

const notFound = (reply: FastifyReply) =>
  reply
    .status(404)
    .headers(HEADERS)
    .send(
      '<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Link not valid</title></head><body><p>This report link is not valid or has expired. Ask for a new link.</p></body></html>',
    );

/**
 * GET /v1/report-views/{reportId}?exp=&sig= — a read-only HTML page for one report, opened from a
 * signed, expiring link. Public (no API key): the signature is the authorization. A bad, expired
 * or unknown link gets the same 404, so links reveal nothing about which reports exist.
 */
export function reportViewRoutes(
  app: FastifyInstance,
  pool: Pool,
  links: ReportLinkSettings,
): void {
  app.get<{ Params: { reportId: string }; Querystring: { exp?: string; sig?: string } }>(
    '/report-views/:reportId',
    { config: { public: true } },
    async (request, reply) => {
      const { reportId } = request.params;
      const { exp, sig } = request.query;
      if (!UUID.test(reportId) || !verifyReportLink(links, reportId, exp, sig))
        return notFound(reply);
      try {
        const report = await domain.getReport(pool, reportId);
        const expiresAt = new Date(Number(exp) * 1000).toISOString();
        return reply.status(200).headers(HEADERS).send(renderReportPage(report, expiresAt));
      } catch (error) {
        if (isAppError(error) && error.statusCode === 404) return notFound(reply);
        throw error;
      }
    },
  );
}
