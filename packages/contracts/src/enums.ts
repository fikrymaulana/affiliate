import { z } from 'zod';

// Mirrors the enum schemas in openapi/openapi.yaml and the CHECK constraints in
// database/migrations/004_schema_reconciliation.sql. test/openapi-contract.test.ts keeps them in sync.

export const MarketCode = z.enum(['ID', 'US']);
export const PublishMode = z.enum(['disabled', 'draft', 'direct']);
export const AuthorizationStatus = z.enum([
  'not_connected',
  'pending',
  'authorized',
  'expired',
  'revoked',
  'error',
]);
export const CapabilityStatus = z.enum([
  'available',
  'requires_authorization',
  'requires_approval',
  'not_supported',
  'unknown',
]);
export const NicheStatus = z.enum(['active', 'paused', 'archived']);
export const PolicyRisk = z.enum(['normal', 'elevated', 'restricted']);
export const ImportKind = z.enum([
  'products',
  'analytics',
  'orders',
  'commission_statements',
  'costs',
]);
export const Availability = z.enum([
  'unknown',
  'available',
  'limited',
  'unavailable',
  'discontinued',
]);
export const EligibilityStatus = z.enum(['unknown', 'eligible', 'ineligible', 'restricted']);
export const ProductLifecycleStatus = z.enum([
  'discovered',
  'candidate',
  'shortlisted',
  'selected',
  'paused',
  'rejected',
  'archived',
]);
export const CampaignStatus = z.enum(['draft', 'active', 'paused', 'completed', 'cancelled']);
export const CampaignProductStatus = z.enum(['proposed', 'selected', 'excluded', 'retired']);
export const ContentAngle = z.enum(['problem', 'before_after', 'gift', 'hack', 'review', 'other']);
export const ContentStatus = z.enum([
  'draft',
  'approved',
  'in_production',
  'ready',
  'rejected',
  'archived',
]);
export const ComplianceResult = z.enum(['pending', 'pass', 'fail', 'review']);
export const RenderStatus = z.enum(['pending', 'rendering', 'rendered', 'failed']);
export const LinkStatus = z.enum(['active', 'expired', 'revoked']);
export const PublicationStatus = z.enum([
  'queued',
  'validating',
  'ready',
  'blocked',
  'submitting',
  'processing',
  'awaiting_creator_action',
  'published',
  'failed',
  'reconciling',
  'cancelled',
]);
export const ProductLinkStatus = z.enum([
  'unknown',
  'not_attached',
  'attached_by_creator',
  'verified',
]);
export const OrderStatus = z.enum(['pending', 'completed', 'cancelled', 'refunded', 'unknown']);
export const CostCategory = z.enum([
  'content_generation',
  'media_generation',
  'rendering',
  'storage',
  'samples',
  'software',
  'other',
]);
export const WorkflowName = z.enum([
  'product-discovery',
  'product-scoring',
  'campaign-planning',
  'content-generation',
  'content-render',
  'compliance-check',
  'content-production',
  'publication-execute',
  'publication-reconcile',
  'publication-monitor',
  'analytics-ingestion',
  'optimization-report',
  'report-generation',
  'creative-generation',
]);
export const RunStatus = z.enum(['queued', 'running', 'succeeded', 'failed', 'cancelled']);
export const ReportType = z.enum([
  'daily_discovery',
  'daily_operations',
  'weekly_campaign',
  'weekly_optimization',
  'custom',
]);
export const Severity = z.enum(['info', 'warning', 'critical']);
export const ExceptionStatus = z.enum(['open', 'acknowledged', 'resolved']);

/** API-client roles (api_clients.role). Not an OpenAPI schema; used by `x-roles`. */
export const ApiRole = z.enum(['owner', 'reviewer', 'automation', 'operator_agent']);

export type MarketCode = z.infer<typeof MarketCode>;
export type PublishMode = z.infer<typeof PublishMode>;
export type CapabilityStatus = z.infer<typeof CapabilityStatus>;
export type PublicationStatus = z.infer<typeof PublicationStatus>;
export type ApiRole = z.infer<typeof ApiRole>;
export type ImportKind = z.infer<typeof ImportKind>;
export type ContentAngle = z.infer<typeof ContentAngle>;
