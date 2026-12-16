import { z } from 'zod';
import {
  AuthorizationStatus,
  CapabilityStatus,
  MarketCode,
  NicheStatus,
  PolicyRisk,
  PublishMode,
} from './enums.js';
import { CurrencyCode, DateTime, page, Uuid, Version } from './primitives.js';

export const Market = z.object({
  id: Uuid,
  code: MarketCode,
  name: z.string(),
  currency: CurrencyCode,
  locale: z.string(),
  timezone: z.string(),
  isActive: z.boolean(),
  freshnessHours: z.number().int().min(1).max(2160),
});
export type Market = z.infer<typeof Market>;
export const MarketPage = page(Market);

/** IANA timezone name accepted by the runtime's Intl implementation. */
export const TimeZone = z.string().refine(
  (zone) => {
    try {
      new Intl.DateTimeFormat('en-US', { timeZone: zone });
      return true;
    } catch {
      return false;
    }
  },
  { message: 'must be a valid IANA time zone' },
);

export const MarketUpdate = z
  .object({
    isActive: z.boolean().optional(),
    timezone: TimeZone.optional(),
    freshnessHours: z.number().int().min(1).max(2160).optional(),
  })
  .refine((value) => Object.keys(value).length > 0, { message: 'at least one field is required' });

export const AccountInput = z.object({
  market: MarketCode,
  platform: z.string().min(1).max(40).default('tiktok'),
  displayName: z.string().max(255).optional(),
  accountType: z.string().max(40).optional(),
  timezone: TimeZone,
});

export const AccountUpdate = z.object({
  version: Version,
  displayName: z.string().max(255).optional(),
  timezone: TimeZone.optional(),
});

export const Account = z.object({
  id: Uuid,
  market: MarketCode,
  platform: z.string(),
  externalAccountId: z.string().nullable(),
  displayName: z.string().nullable(),
  accountType: z.string().nullable(),
  timezone: z.string(),
  authorizationStatus: AuthorizationStatus,
  publishingMode: PublishMode,
  lastVerifiedAt: DateTime.nullable(),
  version: z.number().int(),
});
export type Account = z.infer<typeof Account>;
export const AccountPage = page(Account);

export const PublishingModeChange = z.object({
  mode: PublishMode,
  reason: z.string().min(3),
  confirmDirect: z.boolean().default(false),
  version: Version,
});

export const NicheInput = z.object({
  name: z.string().min(1).max(120),
  description: z.string().optional(),
  rationale: z.string().min(1),
  policyRisk: PolicyRisk.optional(),
  policyNotes: z.string().optional(),
});

export const NicheUpdate = z
  .object({
    status: NicheStatus.optional(),
    policyRisk: PolicyRisk.optional(),
    policyNotes: z.string().optional(),
    description: z.string().optional(),
  })
  .refine((value) => Object.keys(value).length > 0, { message: 'at least one field is required' });

export const Niche = z.object({
  id: Uuid,
  name: z.string(),
  description: z.string().nullable(),
  rationale: z.string().nullable(),
  policyRisk: PolicyRisk,
  policyNotes: z.string().nullable(),
  status: NicheStatus,
  proposedBy: z.string(),
});
export type Niche = z.infer<typeof Niche>;
export const NichePage = page(Niche);

export const Capability = z.object({
  provider: z.string(),
  capability: z.string(),
  status: CapabilityStatus,
  market: MarketCode.nullable(),
  accountId: Uuid.nullable(),
  evidenceUrl: z.string().nullable(),
  notes: z.string().nullable(),
  checkedAt: DateTime,
  isMock: z.boolean(),
});
export type Capability = z.infer<typeof Capability>;
export const CapabilityPage = page(Capability);

const ControlScope = z.enum(['global', 'market', 'account']);

export const ControlSwitchInput = z
  .object({
    scope: ControlScope,
    market: MarketCode.optional(),
    accountId: Uuid.optional(),
    jobsEnabled: z.boolean().optional(),
    publishingEnabled: z.boolean().optional(),
    reason: z.string().min(3),
    version: Version.optional(),
  })
  .refine(
    (v) =>
      (v.scope === 'global' && !v.market && !v.accountId) ||
      (v.scope === 'market' && v.market && !v.accountId) ||
      (v.scope === 'account' && v.accountId),
    { message: 'scope requires: global → nothing, market → market, account → accountId' },
  );

export const ControlSwitch = z.object({
  id: Uuid,
  scope: ControlScope,
  market: MarketCode.nullable(),
  accountId: Uuid.nullable(),
  jobsEnabled: z.boolean(),
  publishingEnabled: z.boolean(),
  reason: z.string().nullable(),
  updatedBy: z.string().nullable(),
  version: z.number().int(),
  updatedAt: DateTime,
});
export type ControlSwitch = z.infer<typeof ControlSwitch>;
export const ControlSwitchPage = page(ControlSwitch);
