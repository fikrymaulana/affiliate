import type { z } from 'zod';
import type * as C from '@autopilot/contracts';

// The API's response shapes, taken from the shared contracts so the dashboard and the API cannot
// drift apart silently.
export interface Page<T> {
  items: T[];
  nextCursor: string | null;
}
export type Health = z.output<typeof C.Health>;
export type Product = z.output<typeof C.Product>;
export type ProductObservation = z.output<typeof C.ProductObservation>;
export type ProductScore = z.output<typeof C.ProductScore>;
export type ImportBatch = z.output<typeof C.ImportBatch>;
export type Niche = z.output<typeof C.Niche>;
export type Campaign = z.output<typeof C.Campaign>;
export type CampaignProduct = z.output<typeof C.CampaignProduct>;
export type ContentPackage = z.output<typeof C.ContentPackage>;
export type ComplianceCheck = z.output<typeof C.ComplianceCheck>;
export type Video = z.output<typeof C.Video>;
export type Publication = z.output<typeof C.Publication>;
export type ControlSwitch = z.output<typeof C.ControlSwitch>;
export type AgentRun = z.output<typeof C.AgentRun>;
export type Report = z.output<typeof C.Report>;
export type OperationalException = z.output<typeof C.OperationalException>;
export type JobAccepted = z.output<typeof C.JobAccepted>;
export type Session = z.output<typeof C.Session>;
export type CreativeProject = z.output<typeof C.CreativeProject>;
export type CreativeProjectSummary = z.output<typeof C.CreativeProjectSummary>;
export type CreativeRevision = z.output<typeof C.CreativeRevision>;
export type CreativeAsset = z.output<typeof C.CreativeAsset>;
export type CreativeConcept = z.output<typeof C.CreativeConcept>;
export type CreativeStoryboard = z.output<typeof C.CreativeStoryboard>;
export type CreativeScene = z.output<typeof C.CreativeScene>;
export type CreativePromptSet = z.output<typeof C.CreativePromptSet>;
export type CreativeSettings = z.output<typeof C.CreativeSettings>;
export type AiCredential = z.output<typeof C.AiCredential>;
export type AiCredentialList = z.output<typeof C.AiCredentialList>;
export type AiCredentialTest = z.output<typeof C.AiCredentialTest>;
