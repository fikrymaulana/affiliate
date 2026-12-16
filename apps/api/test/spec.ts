import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Ajv2020, type ValidateFunction } from 'ajv/dist/2020.js';
import addFormatsModule from 'ajv-formats';
import { parse } from 'yaml';
import { findRepoRoot } from '@autopilot/config';

type Json = Record<string, unknown>;

export interface Operation {
  method: string;
  path: string;
  roles: string[];
  responses: Record<string, Json>;
}

const spec = parse(readFileSync(join(findRepoRoot(), 'openapi/openapi.yaml'), 'utf8')) as {
  paths: Record<string, Record<string, Json>>;
  components: Json & { responses: Record<string, Json> };
};

export const operations: Operation[] = Object.entries(spec.paths).flatMap(([path, item]) =>
  Object.entries(item)
    .filter(([method]) => ['get', 'post', 'put', 'patch', 'delete'].includes(method))
    .map(([method, op]) => ({
      method: method.toUpperCase(),
      path,
      roles: (op['x-roles'] as string[] | undefined) ?? [],
      responses: op.responses as Record<string, Json>,
    })),
);

// ajv-formats is CommonJS: under NodeNext the default import is module.exports, whose `default`
// property is the plugin itself.
const ajv = new Ajv2020({ strict: false, allErrors: true });
addFormatsModule.default(ajv);
ajv.addSchema({ $id: 'openapi.json', components: spec.components });

/** Rewrites local `#/components/...` refs so they resolve against the registered spec. */
function absolutize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(absolutize);
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value).map(([k, v]) => [
        k,
        k === '$ref' && typeof v === 'string' && v.startsWith('#/')
          ? `openapi.json${v}`
          : absolutize(v),
      ]),
    );
  }
  return value;
}

const cache = new Map<string, ValidateFunction | null>();

/** Spec path template for a concrete request path, e.g. /v1/accounts/abc → /accounts/{accountId}. */
export function matchOperation(method: string, url: string): Operation | undefined {
  const path = url.split('?')[0]?.replace(/^\/v1/, '') ?? '';
  return operations.find(
    (op) =>
      op.method === method && new RegExp(`^${op.path.replace(/\{[^}]+\}/g, '[^/]+')}$`).test(path),
  );
}

/**
 * Validates a response against the operation's documented response for that status. Returns a
 * list of problems (empty when valid). An undocumented status is itself a problem.
 */
export function validateResponse(
  method: string,
  url: string,
  status: number,
  body: unknown,
  contentType = 'application/json',
): string[] {
  const op = matchOperation(method, url);
  if (!op) return [`no operation in openapi.yaml for ${method} ${url}`];
  let response = op.responses[String(status)];
  if (!response) return [`status ${status} is not documented for ${method} ${op.path}`];
  const ref = response.$ref as string | undefined;
  if (ref) response = spec.components.responses[ref.split('/').pop() ?? ''] ?? {};
  const content = response.content as Record<string, { schema?: Json }> | undefined;
  const type = contentType.split(';')[0]?.trim() ?? '';
  if (content && !content[type]) {
    return [`content type ${type} is not documented for ${method} ${op.path} ${status}`];
  }
  const schema = content?.[type]?.schema;
  if (!schema) return [];
  const key = `${method} ${op.path} ${status} ${type}`;
  if (!cache.has(key)) cache.set(key, ajv.compile(absolutize(schema) as Json));
  const validate = cache.get(key);
  if (!validate || validate(body)) return [];
  return (validate.errors ?? []).map(
    (e) => `${e.instancePath || '/'} ${e.message ?? ''} ${JSON.stringify(e.params)}`,
  );
}
