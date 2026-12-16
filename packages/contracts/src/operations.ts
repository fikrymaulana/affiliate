import { z } from 'zod';
import { ErrorBody } from './common.js';
import {
  ExceptionStatus,
  MarketCode,
  ReportType,
  RunStatus,
  Severity,
  WorkflowName,
} from './enums.js';
import { DateOnly, DateTime, JsonObject, page, Uuid } from './primitives.js';

export const AgentRunInput = z.object({
  workflow: WorkflowName,
  market: MarketCode,
  input: JsonObject.default({}),
});

export const AgentRun = z.object({
  id: Uuid,
  agentName: z.string(),
  workflow: WorkflowName,
  market: MarketCode.nullable(),
  status: RunStatus,
  triggerType: z.enum(['scheduled', 'manual', 'api', 'retry']),
  traceId: Uuid,
  jobId: z.string().nullable(),
  error: ErrorBody.nullable(),
  createdAt: DateTime,
  startedAt: DateTime.nullable(),
  completedAt: DateTime.nullable(),
});
export type AgentRun = z.infer<typeof AgentRun>;
export const AgentRunPage = page(AgentRun);

export const AgentAction = z.object({
  id: Uuid,
  actionName: z.string(),
  resourceType: z.string().nullable(),
  resourceId: Uuid.nullable(),
  status: z.enum(['started', 'succeeded', 'failed', 'skipped']),
  startedAt: DateTime,
  completedAt: DateTime.nullable(),
});

export const AgentRunDetail = AgentRun.extend({
  input: JsonObject,
  output: JsonObject,
  actions: z.array(AgentAction),
});

export const Job = z.object({
  jobId: z.string(),
  queue: z.string(),
  status: z.enum(['queued', 'active', 'completed', 'failed', 'dead_lettered']),
  attempts: z.number().int().min(0),
  runId: Uuid.nullable(),
  result: JsonObject.nullable(),
  error: ErrorBody.nullable(),
  createdAt: DateTime,
  finishedAt: DateTime.nullable(),
});

export const ReportInput = z.object({
  type: ReportType,
  market: MarketCode.optional(),
  periodStart: DateOnly.optional(),
  periodEnd: DateOnly.optional(),
});

export const Report = z.object({
  id: Uuid,
  type: ReportType,
  market: MarketCode.nullable(),
  periodStart: DateOnly.nullable(),
  periodEnd: DateOnly.nullable(),
  windowStart: DateTime.nullable(),
  windowEnd: DateTime.nullable(),
  status: z.enum(['queued', 'generating', 'ready', 'failed']),
  summary: z.string().nullable(),
  content: JsonObject,
  runId: Uuid.nullable(),
  createdAt: DateTime,
  completedAt: DateTime.nullable(),
});
export const ReportPage = page(Report);

export const ReportAccepted = z.object({
  jobId: z.string(),
  status: z.literal('queued'),
  runId: Uuid,
  reportId: Uuid,
});

export const ReportLinkInput = z.object({
  expiresInHours: z.number().int().min(1).max(720).default(168),
});

export const ReportLink = z.object({
  url: z.url(),
  expiresAt: DateTime,
});

export const OperationalException = z.object({
  id: Uuid,
  market: MarketCode.nullable(),
  accountId: Uuid.nullable(),
  severity: Severity,
  category: z.string(),
  title: z.string(),
  details: JsonObject,
  resourceType: z.string().nullable(),
  resourceId: Uuid.nullable(),
  status: ExceptionStatus,
  traceId: Uuid.nullable(),
  createdAt: DateTime,
  acknowledgedAt: DateTime.nullable(),
  resolvedAt: DateTime.nullable(),
  resolvedBy: z.string().nullable(),
});
export const ExceptionPage = page(OperationalException);

export const AutomationFailureInput = z.object({
  workflow: z.string().min(1).max(120),
  title: z.string().min(3).max(300),
  severity: Severity.default('warning'),
  market: MarketCode.optional(),
  executionId: z.string().max(120).optional(),
  executionUrl: z.url().max(2048).optional(),
  runId: Uuid.optional(),
  details: JsonObject.optional(),
});

export const ExceptionUpdate = z.object({
  status: z.enum(['acknowledged', 'resolved']),
  note: z.string().optional(),
});

export const AuditLog = z.object({
  id: Uuid,
  actorType: z.enum(['owner', 'reviewer', 'automation', 'operator_agent', 'system', 'provider']),
  actorId: z.string().nullable(),
  action: z.string(),
  resourceType: z.string(),
  resourceId: Uuid.nullable(),
  market: MarketCode.nullable(),
  traceId: Uuid.nullable(),
  details: JsonObject,
  createdAt: DateTime,
});
export const AuditLogPage = page(AuditLog);

/** A dashboard login (`POST /sessions`): a session key usable as a Bearer token until expiry. */
export const Session = z.object({
  token: z.string(),
  expiresAt: DateTime,
  user: z.object({ username: z.string(), role: z.enum(['owner', 'reviewer']) }),
});
