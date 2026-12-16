import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import type { z } from 'zod';
import { findRepoRoot } from '@autopilot/config';
import * as contracts from '../src/index.js';

interface SchemaObject {
  type?: string | string[];
  enum?: unknown[];
  properties?: Record<string, unknown>;
  required?: string[];
}

const spec = parse(readFileSync(join(findRepoRoot(), 'openapi/openapi.yaml'), 'utf8')) as {
  components: { schemas: Record<string, SchemaObject> };
};
const schemas = spec.components.schemas;
const exported = contracts as unknown as Record<string, unknown>;

const enumNames = Object.entries(schemas)
  .filter(([, schema]) => schema.type === 'string' && Array.isArray(schema.enum))
  .map(([name]) => name);

describe('contracts match openapi.yaml', () => {
  it('finds enum schemas in the spec', () => {
    expect(enumNames.length).toBeGreaterThan(20);
  });

  it.each(enumNames)('enum %s is exported with identical values', (name) => {
    const zodEnum = exported[name] as z.ZodEnum | undefined;
    expect(zodEnum, `missing export ${name}`).toBeDefined();
    expect([...(zodEnum?.options ?? [])].sort()).toEqual([...(schemas[name]?.enum ?? [])].sort());
  });

  it.each([
    ['Error', contracts.ErrorBody],
    ['Health', contracts.Health],
    ['JobAccepted', contracts.JobAccepted],
  ] as const)('object %s has the same properties and required keys', (name, zodObject) => {
    const schema = schemas[name];
    expect(Object.keys(zodObject.shape).sort()).toEqual(
      Object.keys(schema?.properties ?? {}).sort(),
    );
    const requiredInZod = Object.entries(zodObject.shape)
      .filter(([, field]) => !(field as z.ZodType).safeParse(undefined).success)
      .map(([key]) => key)
      .sort();
    expect(requiredInZod).toEqual([...(schema?.required ?? [])].sort());
  });
});
