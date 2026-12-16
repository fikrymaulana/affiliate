import { z } from 'zod';

export const ErrorBody = z.object({
  code: z.string(),
  message: z.string(),
  correlationId: z.string(),
  retryable: z.boolean(),
  provider: z.string().optional(),
  actionRequired: z.string().optional(),
  details: z.record(z.string(), z.unknown()).optional(),
});
export type ErrorBody = z.infer<typeof ErrorBody>;

export const GateName = z.enum([
  'publish_mode',
  'control_switch',
  'account_authorization',
  'capability',
  'compliance',
  'creator_consent',
  'app_audit',
  'rate_limit',
  'idempotency',
  'mock_provider_in_production',
]);

export const GateDenied = ErrorBody.extend({
  effectiveMode: z.enum(['disabled', 'draft', 'direct']).optional(),
  reasons: z.array(z.object({ gate: GateName, detail: z.string() })).min(1),
});

export const Health = z.object({
  status: z.enum(['ok', 'degraded']),
  timestamp: z.iso.datetime(),
  checks: z
    .object({
      database: z.enum(['ok', 'down']).optional(),
      redis: z.enum(['ok', 'down']).optional(),
    })
    .optional(),
});
export type Health = z.infer<typeof Health>;

export const JobAccepted = z.object({
  jobId: z.string(),
  status: z.literal('queued'),
  runId: z.uuid().optional(),
});
export type JobAccepted = z.infer<typeof JobAccepted>;

export const IdempotencyKey = z.string().min(8).max(255);
