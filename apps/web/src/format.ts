import { html, type Html } from './html.js';

const LOCALE: Record<string, string> = { ID: 'id-ID', US: 'en-US' };

/** A decimal string as money in the market's currency, or "unknown". */
export function money(
  amount: string | null | undefined,
  currency: string,
  market?: string,
): string {
  if (amount === null || amount === undefined) return 'unknown';
  const value = Number(amount);
  if (!Number.isFinite(value)) return 'unknown';
  return new Intl.NumberFormat(LOCALE[market ?? ''] ?? 'en-US', {
    style: 'currency',
    currency,
    maximumFractionDigits: currency === 'IDR' ? 0 : 2,
  }).format(value);
}

export const percent = (rate: number | null | undefined): string =>
  rate === null || rate === undefined ? 'unknown' : `${(rate * 100).toFixed(rate < 0.1 ? 1 : 0)}%`;

export const score = (value: number | null | undefined): string =>
  value === null || value === undefined ? 'n/a' : String(Math.round(value));

const UNITS: [Intl.RelativeTimeFormatUnit, number][] = [
  ['day', 86_400_000],
  ['hour', 3_600_000],
  ['minute', 60_000],
];

export function relative(iso: string, now: number = Date.now()): string {
  const diff = Date.parse(iso) - now;
  const rtf = new Intl.RelativeTimeFormat('en', { numeric: 'auto' });
  for (const [unit, ms] of UNITS) {
    if (Math.abs(diff) >= ms || unit === 'minute') return rtf.format(Math.round(diff / ms), unit);
  }
  return iso;
}

const absolute = (iso: string): string =>
  new Date(iso).toLocaleString('en-GB', {
    timeZone: 'Asia/Jakarta',
    dateStyle: 'medium',
    timeStyle: 'short',
  }) + ' WIB';

/** A machine-readable time with a relative label and the absolute Jakarta time on hover. */
export function time(iso: string | null | undefined): Html {
  if (!iso) return html`<span class="muted">never</span>`;
  return html`<time datetime="${iso}" title="${absolute(iso)}">${relative(iso)}</time>`;
}

/** `snake_case` enum values as words: `awaiting_creator_action` → `awaiting creator action`. */
export const words = (value: string): string => value.replaceAll('_', ' ');

/** Status tone, used for the small status labels. Color is never the only signal: the word is. */
export type Tone = 'attention' | 'bad' | 'good' | 'neutral';

const TONES: Record<string, Tone> = {
  draft: 'attention',
  review: 'attention',
  pending: 'neutral',
  awaiting_creator_action: 'attention',
  open: 'attention',
  critical: 'bad',
  warning: 'attention',
  failed: 'bad',
  fail: 'bad',
  blocked: 'bad',
  dead_lettered: 'bad',
  rejected: 'bad',
  approved: 'good',
  pass: 'good',
  succeeded: 'good',
  published: 'good',
  ready: 'good',
  rendered: 'good',
  resolved: 'good',
  selected: 'good',
  active: 'good',
};

export function status(value: string, label: string = words(value)): Html {
  return html`<span class="status status-${TONES[value] ?? 'neutral'}">${label}</span>`;
}

/** The provenance tag: whether a value is a recorded fact or someone's estimate. */
export function provenance(evidenceType: string | null | undefined): Html {
  if (!evidenceType) return html``;
  const estimate = /estimate|third_party|research/.test(evidenceType);
  return html`<span
    class="prov ${estimate ? 'prov-est' : 'prov-fact'}"
    title="Evidence: ${words(evidenceType)}"
    >${estimate ? 'estimate' : 'recorded'}</span
  >`;
}

/**
 * A link to an outside page (seller or source URL). Only http(s) URLs become links, so a
 * `javascript:` URL in imported data is shown as text and can never run.
 */
export function external(url: string | null | undefined, label?: string): Html {
  if (!url) return html`<span class="muted">none</span>`;
  const ok = isHttpUrl(url);
  const text = label ?? url;
  return ok
    ? html`<a class="untrusted-link" href="${url}" rel="noopener noreferrer" target="_blank"
        >${text}</a
      >`
    : html`<span class="untrusted">${text}</span>`;
}

function isHttpUrl(url: string): boolean {
  try {
    return ['http:', 'https:'].includes(new URL(url).protocol);
  } catch {
    return false;
  }
}

/** Any JSON value as display text: plain values as-is, anything else as compact JSON. */
export function display(value: unknown): string {
  if (value === null || value === undefined) return 'n/a';
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  return JSON.stringify(value) ?? '';
}

/** An actor as people know it: dashboard sessions (`session:<user>:<key>`) show the username. */
export function actor(name: string | null | undefined): string {
  if (!name) return 'unknown';
  const session = /^session:([^:]+):/.exec(name);
  return session?.[1] ?? name;
}
