import { z } from 'zod';
import {
  Job,
  AgentRun,
  AgentRunDetail,
  AgentRunInput,
  AgentRunPage,
  AuditLogPage,
  AutomationFailureInput,
  ExceptionPage,
  ExceptionStatus,
  ExceptionUpdate,
  MarketCode,
  OperationalException,
  Report,
  ReportAccepted,
  ReportInput,
  ReportLink,
  ReportLinkInput,
  ReportPage,
  ReportType,
  RunStatus,
  Severity,
  WorkflowName,
} from '@autopilot/contracts';
import * as domain from '@autopilot/domain';
import { idParam, pageQuery } from '../route.js';
import { createReportLink } from '../report-links.js';
import { stateMetrics } from '../metrics.js';
import { READ_ALL, type RouteKit } from './kit.js';

export function operationsRoutes({ route, pool, settings }: RouteKit): void {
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
    handler: ({ domain: ctx, body }) => domain.requestRun(ctx, body),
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
    url: '/metrics',
    roles: ['owner', 'automation'],
    response: z.string(),
    handler: async ({ reply }) => {
      void reply.type('text/plain; version=0.0.4; charset=utf-8');
      const lines = [
        ...(settings.metrics?.http.render() ?? []),
        ...(await stateMetrics(pool, settings.metrics?.queueCounts)),
        '# HELP autopilot_process_resident_bytes Resident memory of this API process.',
        '# TYPE autopilot_process_resident_bytes gauge',
        `autopilot_process_resident_bytes ${process.memoryUsage().rss}`,
      ];
      return `${lines.join('\n')}\n`;
    },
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
    method: 'POST',
    url: '/reports',
    roles: ['owner', 'automation'],
    body: ReportInput,
    response: ReportAccepted,
    status: 202,
    handler: ({ domain: ctx, body }) => domain.requestReport(ctx, body),
  });

  route({
    method: 'POST',
    url: '/reports/:reportId/links',
    roles: ['owner', 'automation'],
    params: idParam('reportId'),
    body: ReportLinkInput,
    response: ReportLink,
    status: 201,
    handler: async ({ domain: ctx, params, body }) => {
      const report = await domain.getReport(pool, params.reportId);
      const link = createReportLink(settings.reportLinks, report.id, body.expiresInHours);
      await domain.recordAudit(pool, ctx, {
        action: 'report.link_created',
        resourceType: 'report',
        resourceId: report.id,
        details: { expiresAt: link.expiresAt },
      });
      return link;
    },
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
      createdAfter: z.iso.datetime({ offset: true }).optional(),
      ...pageQuery,
    }),
    response: ExceptionPage,
    handler: ({ query }) => domain.listExceptions(pool, query, query),
  });

  route({
    method: 'POST',
    url: '/exceptions',
    roles: ['owner', 'automation'],
    body: AutomationFailureInput,
    response: OperationalException,
    status: 201,
    handler: ({ domain: ctx, body }) => domain.recordAutomationFailure(ctx, body),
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
