import { z } from 'zod';
import {
  AiActiveCredential,
  AiCredential,
  AiCredentialInput,
  AiCredentialList,
  AiCredentialTest,
  AiCredentialUpdate,
} from '@autopilot/contracts';
import * as domain from '@autopilot/domain';
import { createCreativeWriter, type ModelCheck, type WriterConfig } from '@autopilot/providers';
import { AppError } from '@autopilot/observability';
import { idParam } from '../route.js';
import type { RouteKit } from './kit.js';

// AI keys are the owner's alone: reading the list, adding, switching and testing.
const OWNER = ['owner'] as const;
const credentialParam = idParam('credentialId');

/** Default model check: a free model lookup at the provider. Tests inject their own. */
export const checkWithProvider = (config: WriterConfig): Promise<ModelCheck> =>
  createCreativeWriter(config).checkModel();

export function aiRoutes({ route, pool, settings }: RouteKit): void {
  const vault = () => {
    if (!settings.secrets)
      throw new AppError(
        'SECRETS_NOT_CONFIGURED',
        'Keys cannot be stored: the server has no SECRETS_ENCRYPTION_KEY.',
        { statusCode: 409 },
      );
    return settings.secrets;
  };
  const list = async () => ({
    items: await domain.listAiCredentials(pool),
    fallback: settings.aiFallback ?? null,
    storageReady: Boolean(settings.secrets),
  });

  route({
    method: 'GET',
    url: '/ai/credentials',
    roles: OWNER,
    response: AiCredentialList,
    handler: list,
  });

  route({
    method: 'POST',
    url: '/ai/credentials',
    roles: OWNER,
    body: AiCredentialInput,
    response: AiCredential,
    status: 201,
    handler: ({ domain: ctx, body }) => domain.createAiCredential(ctx, vault(), body),
  });

  route({
    method: 'PATCH',
    url: '/ai/credentials/:credentialId',
    roles: OWNER,
    params: credentialParam,
    body: AiCredentialUpdate,
    response: AiCredential,
    handler: ({ domain: ctx, params, body }) =>
      domain.updateAiCredential(ctx, vault(), params.credentialId, body),
  });

  route({
    method: 'DELETE',
    url: '/ai/credentials/:credentialId',
    roles: OWNER,
    params: credentialParam,
    response: z.undefined(),
    status: 204,
    handler: async ({ domain: ctx, params }) => {
      await domain.removeAiCredential(ctx, vault(), params.credentialId);
      return undefined;
    },
  });

  route({
    method: 'PUT',
    url: '/ai/active-credential',
    roles: OWNER,
    body: AiActiveCredential,
    response: AiCredentialList,
    handler: async ({ domain: ctx, body }) => {
      await domain.setActiveAiCredential(ctx, body.credentialId);
      return list();
    },
  });

  route({
    method: 'POST',
    url: '/ai/credentials/:credentialId/test',
    roles: OWNER,
    params: credentialParam,
    response: AiCredentialTest,
    handler: async ({ params }) => {
      const c = await domain.aiCredentialForUse(pool, vault(), params.credentialId);
      const check = settings.aiCheck ?? checkWithProvider;
      const result = await check({
        provider: c.provider,
        apiKey: c.apiKey,
        model: c.model,
        price: c.price,
        baseUrl: c.baseUrl,
        structuredOutput: c.structuredOutput,
      });
      return domain.recordAiCredentialTest(pool, params.credentialId, result);
    },
  });
}
