import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { z } from 'zod';
import { findRepoRoot } from '@autopilot/config';
import * as contracts from '../src/index.js';

interface SchemaObject {
  type?: string | string[];
  enum?: unknown[];
  properties?: Record<string, unknown>;
  required?: string[];
  allOf?: SchemaObject[];
  $ref?: string;
}

const spec = parse(readFileSync(join(findRepoRoot(), 'openapi/openapi.yaml'), 'utf8')) as {
  components: { schemas: Record<string, SchemaObject> };
};
const schemas = spec.components.schemas;
const exported = contracts as unknown as Record<string, unknown>;

function resolve(schema: SchemaObject): SchemaObject {
  if (schema.$ref) {
    const name = schema.$ref.replace('#/components/schemas/', '');
    return resolve(schemas[name] ?? {});
  }
  return schema;
}

/** Flattens allOf compositions into one property set and required list. */
function flatten(schema: SchemaObject): { properties: string[]; required: string[] } {
  const s = resolve(schema);
  const parts = s.allOf ? s.allOf.map(flatten) : [];
  return {
    properties: [
      ...new Set([...Object.keys(s.properties ?? {}), ...parts.flatMap((p) => p.properties)]),
    ],
    required: [...new Set([...(s.required ?? []), ...parts.flatMap((p) => p.required)])],
  };
}

const enumNames = Object.entries(schemas)
  .filter(([, schema]) => schema.type === 'string' && Array.isArray(schema.enum))
  .map(([name]) => name);

const objectNames = Object.entries(schemas)
  .filter(([, schema]) => schema.type === 'object' || schema.allOf)
  .map(([name]) => name);

describe('contracts match openapi.yaml', () => {
  it('finds enum and object schemas in the spec', () => {
    expect(enumNames.length).toBeGreaterThan(20);
    expect(objectNames.length).toBeGreaterThan(50);
  });

  it.each(enumNames)('enum %s is exported with identical values', (name) => {
    const zodEnum = exported[name] as z.ZodEnum | undefined;
    expect(zodEnum, `missing export ${name}`).toBeDefined();
    expect([...(zodEnum?.options ?? [])].sort()).toEqual([...(schemas[name]?.enum ?? [])].sort());
  });

  // `Error` would shadow the global, so the Zod schema is exported as ErrorBody.
  const exportName = (name: string) => (name === 'Error' ? 'ErrorBody' : name);

  it.each(objectNames)(
    'object %s has the same properties and requires every spec-required key',
    (name) => {
      const zodObject = exported[exportName(name)];
      expect(zodObject, `missing export ${name}`).toBeInstanceOf(z.ZodObject);
      const shape = (zodObject as z.ZodObject).shape;
      const { properties, required } = flatten(schemas[name] ?? {});
      expect(Object.keys(shape).sort()).toEqual([...properties].sort());
      const optionalInZod = Object.entries(shape)
        .filter(([, field]) => (field as z.ZodType).safeParse(undefined).success)
        .map(([key]) => key);
      expect(required.filter((key) => optionalInZod.includes(key))).toEqual([]);
    },
  );
});
