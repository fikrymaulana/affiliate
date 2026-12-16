import { createHmac, timingSafeEqual } from 'node:crypto';

export interface ReportLinkSettings {
  /** HMAC key (REPORT_LINK_SECRET). */
  secret: string;
  /** Origin the browser uses to reach the API, e.g. https://ops.example.com. */
  baseUrl: string;
}

export const VIEW_PATH = '/v1/report-views';
export const DEFAULT_LINK_HOURS = 168;
export const MAX_LINK_HOURS = 720;

const sign = (secret: string, reportId: string, expires: number) =>
  createHmac('sha256', secret).update(`report-view:v1:${reportId}:${expires}`).digest('base64url');

/**
 * A read-only link to one report that expires. The URL carries no API key: only the report id,
 * the expiry (unix seconds) and an HMAC over both. Rotating REPORT_LINK_SECRET revokes every link.
 */
export function createReportLink(
  settings: ReportLinkSettings,
  reportId: string,
  hours: number,
  now = Date.now(),
) {
  const expires = Math.floor(now / 1000) + Math.round(hours * 3600);
  const url = `${settings.baseUrl}${VIEW_PATH}/${reportId}?exp=${expires}&sig=${sign(settings.secret, reportId, expires)}`;
  return { url, expiresAt: new Date(expires * 1000).toISOString() };
}

/** True only for an unexpired link signed with the current secret. */
export function verifyReportLink(
  settings: ReportLinkSettings,
  reportId: string,
  exp: unknown,
  sig: unknown,
  now = Date.now(),
): boolean {
  if (typeof exp !== 'string' || typeof sig !== 'string' || !/^\d{1,12}$/.test(exp)) return false;
  const expires = Number(exp);
  if (expires * 1000 <= now) return false;
  const expected = Buffer.from(sign(settings.secret, reportId, expires));
  const given = Buffer.from(sig);
  return given.length === expected.length && timingSafeEqual(given, expected);
}
