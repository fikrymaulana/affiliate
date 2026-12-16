import { z } from 'zod';
import {
  Job,
  AgentRun,
  AgentRunDetail,
  AgentRunInput,
  AgentRunPage,
  AuditLogPage,
  ExceptionPage,
  ExceptionStatus,
  ExceptionUpdate,
  MarketCode,
  OperationalException,
  Report,
  ReportPage,
  ReportType,
  RunStatus,
  Severity,
  WorkflowName,
} from '@autopilot/contracts';
import * as domain from '@autopilot/domain';
import { idParam, pageQuery } from '../route.js';
import { READ_ALL, type RouteKit } from './kit.js';

export function operationsRoutes({ route, pool }: RouteKit): void {
  route({
    method: 'GET',
    url: '/agent/runs',
    roles: READ_ALL,
    query: z.object({
      market: MarketCode.optional(),
      workflow: WorkflowName.optional(),
      status: RunStatus.optional(),
      ...pageQuery,
    }),
    response: AgentRunPage,
    handler: ({ query }) => domain.listRuns(pool, query, query),
  });

  route({
    method: 'POST',
    url: '/agent/runs',
    roles: ['owner', 'automation'],
    body: AgentRunInput,
    response: AgentRun,
    status: 202,
    handler: ({ domain: ctx, body }) => domain.startRun(ctx, body),
  });

  route({
    method: 'GET',
    url: '/agent/runs/:runId',
    roles: READ_ALL,
    params: idParam('runId'),
    response: AgentRunDetail,
    handler: ({ params }) => domain.getRun(pool, params.runId),
  });

  route({
    method: 'GET',
    url: '/jobs/:jobId',
    roles: READ_ALL,
    params: z.object({ jobId: z.string().min(1).max(255) }),
    response: Job,
    handler: ({ params }) => domain.getJob(pool, params.jobId),
  });

  route({
    method: 'GET',
    url: '/reports',
    roles: READ_ALL,
    query: z.object({ market: MarketCode.optional(), type: ReportType.optional(), ...pageQuery }),
    response: ReportPage,
    handler: ({ query }) => domain.listReports(pool, query, query),
  });

  route({
    method: 'GET',
    url: '/reports/:reportId',
    roles: READ_ALL,
    params: idParam('reportId'),
    response: Report,
    handler: ({ params }) => domain.getReport(pool, params.reportId),
  });

  route({
    method: 'GET',
    url: '/exceptions',
    roles: READ_ALL,
    query: z.object({
      market: MarketCode.optional(),
      status: ExceptionStatus.optional(),
      severity: Severity.optional(),
      ...pageQuery,
    }),
    response: ExceptionPage,
    handler: ({ query }) => domain.listExceptions(pool, query, query),
  });

  route({
    method: 'PATCH',
    url: '/exceptions/:exceptionId',
    roles: ['owner', 'reviewer'],
    params: idParam('exceptionId'),
    body: ExceptionUpdate,
    response: OperationalException,
    handler: ({ domain: ctx, params, body }) =>
      domain.updateException(ctx, params.exceptionId, body),
  });

  route({
    method: 'GET',
    url: '/audit-logs',
    roles: ['owner', 'reviewer'],
    query: z.object({
      resourceType: z.string().max(80).optional(),
      resourceId: z.uuid().optional(),
      since: z.iso.datetime({ offset: true }).optional(),
      ...pageQuery,
    }),
    response: AuditLogPage,
    handler: ({ query }) => domain.listAuditLogs(pool, query, query),
  });
}
