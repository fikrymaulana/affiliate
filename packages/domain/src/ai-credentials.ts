import { knownPrice, type AiCredential, type AiProvider } from '@autopilot/contracts';
import { withTransaction, type Queryable } from '@autopilot/database';
import { recordAudit } from './audit.js';
import { invalid, iso, isoRequired, notFound, type DomainContext } from './shared.js';

/** Where keys are kept (the encrypted secret store). Only a reference is stored in the database. */
export interface SecretVault {
  put(value: string, label?: string): Promise<string>;
  get(ref: string): Promise<string>;
  delete(ref: string): Promise<void>;
}

interface Row {
  id: string;
  provider: AiProvider;
  label: string;
  model: string;
  secret_ref: string;
  key_hint: string;
  base_url: string | null;
  structured_output: 'json_schema' | 'json_object' | null;
  input_price_per_mtok: string | null;
  output_price_per_mtok: string | null;
  is_active: boolean;
  last_tested_at: Date | null;
  last_test_ok: boolean | null;
  last_test_message: string | null;
  created_by: string;
  created_at: Date;
  updated_at: Date;
}

const toCredential = (r: Row): AiCredential => ({
  id: r.id,
  provider: r.provider,
  label: r.label,
  model: r.model,
  keyHint: r.key_hint,
  baseUrl: r.base_url,
  structuredOutput: r.structured_output,
  inputPricePerMTok: r.input_price_per_mtok === null ? null : Number(r.input_price_per_mtok),
  outputPricePerMTok: r.output_price_per_mtok === null ? null : Number(r.output_price_per_mtok),
  active: r.is_active,
  lastTestedAt: iso(r.last_tested_at),
  lastTestOk: r.last_test_ok,
  lastTestMessage: r.last_test_message,
  createdBy: r.created_by,
  createdAt: isoRequired(r.created_at),
  updatedAt: isoRequired(r.updated_at),
});

const hint = (key: string) => `…${key.slice(-4)}`;

// The app's own containers and the usual cloud metadata addresses: an endpoint URL must not point
// the worker (with a key attached) at them. A self-hosted model is reached by its LAN or tailnet address.
const BLOCKED_HOSTS = new Set([
  'localhost',
  'postgres',
  'redis',
  'n8n',
  'api',
  'worker',
  'web',
  'migrate',
  'affiliate-postgres',
  'affiliate-redis',
  'affiliate-n8n',
  'affiliate-api',
  'affiliate-worker',
  'affiliate-web',
  'metadata.google.internal',
]);

/** Validates and normalizes an OpenAI-compatible base URL (no trailing slash). */
export function checkEndpointUrl(raw: string): string {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    throw invalid(
      'BAD_ENDPOINT_URL',
      'Enter the full base URL, e.g. https://openrouter.ai/api/v1.',
    );
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:')
    throw invalid(
      'BAD_ENDPOINT_URL',
      'The base URL must start with https:// (or http:// for a server on your own network).',
    );
  if (url.username || url.password || url.search || url.hash)
    throw invalid(
      'BAD_ENDPOINT_URL',
      'Put the key in the key field; the base URL takes no login, query or fragment.',
    );
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (
    BLOCKED_HOSTS.has(host) ||
    host.endsWith('.localhost') ||
    /^127\./.test(host) ||
    /^0\./.test(host) ||
    /^169\.254\./.test(host) ||
    host === '::1' ||
    host === '0.0.0.0' ||
    /^fe80:/.test(host) ||
    host === 'fd00:ec2::254'
  )
    throw invalid(
      'BLOCKED_ENDPOINT',
      'That address points at this server itself or a metadata service. For a model running on this server, use its LAN or tailnet address.',
    );
  return url.toString().replace(/\/+$/, '');
}

/** Endpoint fields: required for openai_compatible, refused for the named providers. */
function endpointFor(
  provider: AiProvider,
  baseUrl: string | null | undefined,
  structuredOutput: 'json_schema' | 'json_object' | null | undefined,
): [string | null, 'json_schema' | 'json_object' | null] {
  if (provider !== 'openai_compatible') {
    if (baseUrl)
      throw invalid('ENDPOINT_NOT_ALLOWED', 'Only an OpenAI-compatible entry takes a base URL.');
    return [null, null];
  }
  if (!baseUrl) throw invalid('ENDPOINT_REQUIRED', 'Enter the endpoint’s base URL.');
  return [checkEndpointUrl(baseUrl), structuredOutput ?? 'json_schema'];
}

async function row(db: Queryable, id: string, lock = false): Promise<Row> {
  const { rows } = await db.query<Row>(
    `SELECT * FROM ai_credentials WHERE id = $1 AND removed_at IS NULL ${lock ? 'FOR UPDATE' : ''}`,
    [id],
  );
  if (!rows[0]) throw notFound('AI key');
  return rows[0];
}

/** Entered prices, or the list price the app knows; one of them is needed to meter spend. */
function pricesFor(
  provider: AiProvider,
  model: string,
  input: number | null | undefined,
  output: number | null | undefined,
): [number | null, number | null] {
  if (input != null && output != null) return [input, output];
  if (input != null || output != null)
    throw invalid('PRICE_INCOMPLETE', 'Enter both the input and the output price, or neither.');
  if (knownPrice(provider, model)) return [null, null];
  throw invalid(
    'PRICE_REQUIRED',
    `The app doesn't know the price of ${model}. Enter its input and output price per million tokens so spending can be counted against the monthly AI budget.`,
  );
}

export async function listAiCredentials(db: Queryable): Promise<AiCredential[]> {
  const { rows } = await db.query<Row>(
    'SELECT * FROM ai_credentials WHERE removed_at IS NULL ORDER BY is_active DESC, created_at',
  );
  return rows.map(toCredential);
}

async function activate(db: Queryable, id: string | null) {
  await db.query(
    'UPDATE ai_credentials SET is_active = false, updated_at = now() WHERE is_active AND id IS DISTINCT FROM $1',
    [id],
  );
  if (id)
    await db.query('UPDATE ai_credentials SET is_active = true, updated_at = now() WHERE id = $1', [
      id,
    ]);
}

export async function createAiCredential(
  ctx: DomainContext,
  vault: SecretVault,
  input: {
    provider: AiProvider;
    label: string;
    model: string;
    apiKey?: string | undefined;
    copyKeyFrom?: string | undefined;
    baseUrl?: string | undefined;
    structuredOutput?: 'json_schema' | 'json_object' | undefined;
    inputPricePerMTok?: number | undefined;
    outputPricePerMTok?: number | undefined;
    activate?: boolean | undefined;
  },
): Promise<AiCredential> {
  const [inPrice, outPrice] = pricesFor(
    input.provider,
    input.model,
    input.inputPricePerMTok,
    input.outputPricePerMTok,
  );
  const [baseUrl, structuredOutput] = endpointFor(
    input.provider,
    input.baseUrl,
    input.structuredOutput,
  );
  let apiKey = input.apiKey;
  if (input.copyKeyFrom) {
    if (apiKey) throw invalid('KEY_TWICE', 'Give a key or copy one from another entry, not both.');
    const source = await row(ctx.pool, input.copyKeyFrom);
    if (source.provider !== input.provider)
      throw invalid('PROVIDER_MISMATCH', 'Copy a key only from an entry of the same provider.');
    // A key belongs to its endpoint: copying it elsewhere would send it to another service.
    if (source.base_url !== baseUrl)
      throw invalid('ENDPOINT_MISMATCH', 'Copy a key only to an entry with the same base URL.');
    apiKey = await vault.get(source.secret_ref);
  }
  if (!apiKey) throw invalid('KEY_REQUIRED', 'Enter the API key.');
  const ref = await vault.put(apiKey, `ai:${input.provider}:${input.label}`);
  try {
    return await withTransaction(ctx.pool, async (tx) => {
      const { rows } = await tx.query<{ id: string }>(
        `INSERT INTO ai_credentials (provider, label, model, secret_ref, key_hint, input_price_per_mtok, output_price_per_mtok, created_by, base_url, structured_output)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) RETURNING id`,
        [
          input.provider,
          input.label,
          input.model,
          ref,
          hint(apiKey),
          inPrice,
          outPrice,
          ctx.actor.name,
          baseUrl,
          structuredOutput,
        ],
      );
      const id = (rows[0] as { id: string }).id;
      const { rows: any } = await tx.query('SELECT 1 FROM ai_credentials WHERE is_active');
      // The first key becomes active by itself; later ones only when asked.
      if (input.activate || any.length === 0) await activate(tx, id);
      await recordAudit(tx, ctx, {
        action: 'ai_credential.created',
        resourceType: 'ai_credential',
        resourceId: id,
        details: {
          provider: input.provider,
          model: input.model,
          baseUrl,
          keyHint: hint(apiKey),
          copiedFrom: input.copyKeyFrom ?? null,
        },
      });
      return toCredential(await row(tx, id));
    });
  } catch (error) {
    await vault.delete(ref).catch(() => undefined);
    throw error;
  }
}

export async function updateAiCredential(
  ctx: DomainContext,
  vault: SecretVault,
  id: string,
  input: {
    label?: string | undefined;
    model?: string | undefined;
    apiKey?: string | undefined;
    baseUrl?: string | undefined;
    structuredOutput?: 'json_schema' | 'json_object' | undefined;
    inputPricePerMTok?: number | null | undefined;
    outputPricePerMTok?: number | null | undefined;
  },
): Promise<AiCredential> {
  const current = await row(ctx.pool, id);
  const model = input.model ?? current.model;
  const [baseUrl, structuredOutput] = endpointFor(
    current.provider,
    input.baseUrl ?? current.base_url,
    input.structuredOutput ?? current.structured_output,
  );
  // Sending the stored key to a new address needs the key typed again, so a borrowed session
  // can't redirect it to another server.
  if (baseUrl !== current.base_url && !input.apiKey)
    throw invalid('KEY_REQUIRED', 'Enter the key again when you change the base URL.');
  const priceGiven =
    input.inputPricePerMTok !== undefined || input.outputPricePerMTok !== undefined;
  const [inPrice, outPrice] = pricesFor(
    current.provider,
    model,
    priceGiven
      ? input.inputPricePerMTok
      : current.input_price_per_mtok === null
        ? null
        : Number(current.input_price_per_mtok),
    priceGiven
      ? input.outputPricePerMTok
      : current.output_price_per_mtok === null
        ? null
        : Number(current.output_price_per_mtok),
  );
  const newRef = input.apiKey
    ? await vault.put(input.apiKey, `ai:${current.provider}:${current.label}`)
    : null;
  const updated = await withTransaction(ctx.pool, async (tx) => {
    await row(tx, id, true);
    await tx.query(
      `UPDATE ai_credentials SET label = $2, model = $3::varchar, secret_ref = COALESCE($4::text, secret_ref),
              key_hint = COALESCE($5::varchar, key_hint),
              input_price_per_mtok = $6, output_price_per_mtok = $7,
              base_url = $8, structured_output = $9,
              -- A new key or model has not been tested yet.
              last_tested_at = CASE WHEN $4::text IS NULL AND $3::varchar = model THEN last_tested_at END,
              last_test_ok = CASE WHEN $4::text IS NULL AND $3::varchar = model THEN last_test_ok END,
              last_test_message = CASE WHEN $4::text IS NULL AND $3::varchar = model THEN last_test_message END,
              updated_at = now()
        WHERE id = $1`,
      [
        id,
        input.label ?? current.label,
        model,
        newRef,
        input.apiKey ? hint(input.apiKey) : null,
        inPrice,
        outPrice,
        baseUrl,
        structuredOutput,
      ],
    );
    await recordAudit(tx, ctx, {
      action: 'ai_credential.updated',
      resourceType: 'ai_credential',
      resourceId: id,
      details: {
        fields: Object.keys(input).filter((k) => k !== 'apiKey'),
        keyReplaced: Boolean(input.apiKey),
        model,
      },
    });
    return toCredential(await row(tx, id));
  });
  if (newRef) await vault.delete(current.secret_ref).catch(() => undefined);
  return updated;
}

/** Makes one entry the writer's key, or none (the server's ANTHROPIC_API_KEY then applies). */
export async function setActiveAiCredential(ctx: DomainContext, id: string | null) {
  await withTransaction(ctx.pool, async (tx) => {
    if (id) await row(tx, id, true);
    await activate(tx, id);
    await recordAudit(tx, ctx, {
      action: 'ai_credential.activated',
      resourceType: 'ai_credential',
      resourceId: id,
      details: { active: id ?? 'none (server key)' },
    });
  });
  return listAiCredentials(ctx.pool);
}

/** Removes an entry and destroys its stored key. */
export async function removeAiCredential(ctx: DomainContext, vault: SecretVault, id: string) {
  const ref = await withTransaction(ctx.pool, async (tx) => {
    const r = await row(tx, id, true);
    await tx.query(
      'UPDATE ai_credentials SET is_active = false, removed_at = now(), updated_at = now() WHERE id = $1',
      [id],
    );
    await recordAudit(tx, ctx, {
      action: 'ai_credential.removed',
      resourceType: 'ai_credential',
      resourceId: id,
      details: { provider: r.provider, keyHint: r.key_hint },
    });
    return r.secret_ref;
  });
  await vault.delete(ref).catch(() => undefined);
}

export interface ResolvedCredential {
  id: string;
  provider: AiProvider;
  model: string;
  apiKey: string;
  price: { input: number; output: number } | null;
  baseUrl: string | null;
  structuredOutput: 'json_schema' | 'json_object' | null;
}

async function resolve(vault: SecretVault, r: Row): Promise<ResolvedCredential> {
  return {
    id: r.id,
    provider: r.provider,
    model: r.model,
    apiKey: await vault.get(r.secret_ref),
    baseUrl: r.base_url,
    structuredOutput: r.structured_output,
    price:
      r.input_price_per_mtok !== null && r.output_price_per_mtok !== null
        ? { input: Number(r.input_price_per_mtok), output: Number(r.output_price_per_mtok) }
        : null,
  };
}

/** The key a test call should use. Never returned by the API. */
export async function aiCredentialForUse(db: Queryable, vault: SecretVault, id: string) {
  return resolve(vault, await row(db, id));
}

/** The active entry, decrypted for the worker's writer; null when none is active. */
export async function activeAiCredential(
  db: Queryable,
  vault: SecretVault,
): Promise<ResolvedCredential | null> {
  const { rows } = await db.query<Row>(
    'SELECT * FROM ai_credentials WHERE is_active AND removed_at IS NULL',
  );
  return rows[0] ? resolve(vault, rows[0]) : null;
}

export async function recordAiCredentialTest(
  db: Queryable,
  id: string,
  result: { ok: boolean; message: string },
) {
  const { rows } = await db.query<{ last_tested_at: Date }>(
    `UPDATE ai_credentials SET last_tested_at = now(), last_test_ok = $2, last_test_message = $3 WHERE id = $1 RETURNING last_tested_at`,
    [id, result.ok, result.message.slice(0, 500)],
  );
  return { ...result, testedAt: isoRequired((rows[0] as { last_tested_at: Date }).last_tested_at) };
}
