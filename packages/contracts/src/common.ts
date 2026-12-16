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
