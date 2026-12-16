import { z } from 'zod';
import {
  Account,
  AccountInput,
  AccountPage,
  AccountUpdate,
  CapabilityPage,
  ControlSwitch,
  ControlSwitchInput,
  ControlSwitchPage,
  Market,
  MarketCode,
  MarketPage,
  MarketUpdate,
  Niche,
  NicheInput,
  NichePage,
  NicheStatus,
  NicheUpdate,
  PublishingModeChange,
} from '@autopilot/contracts';
import * as domain from '@autopilot/domain';
import { idParam, pageQuery } from '../route.js';
import { READ_ALL, type RouteKit } from './kit.js';

export function configRoutes({ route, pool }: RouteKit): void {
  route({
    method: 'GET',
    url: '/markets',
    roles: READ_ALL,
    response: MarketPage,
    handler: () => domain.listMarkets(pool),
  });

  route({
    method: 'PATCH',
    url: '/markets/:marketCode',
    roles: ['owner'],
    params: z.object({ marketCode: MarketCode }),
    body: MarketUpdate,
    response: Market,
    handler: ({ domain: ctx, params, body }) => domain.updateMarket(ctx, params.marketCode, body),
  });

  route({
    method: 'GET',
    url: '/accounts',
    roles: READ_ALL,
    query: z.object({ market: MarketCode.optional(), ...pageQuery }),
    response: AccountPage,
    handler: ({ query }) => domain.listAccounts(pool, query, query),
  });

  route({
    method: 'POST',
    url: '/accounts',
    roles: ['owner'],
    body: AccountInput,
    response: Account,
    status: 201,
    handler: ({ domain: ctx, body }) => domain.createAccount(ctx, body),
  });

  route({
    method: 'GET',
    url: '/accounts/:accountId',
    roles: READ_ALL,
    params: idParam('accountId'),
    response: Account,
    handler: ({ params }) => domain.getAccount(pool, params.accountId),
  });

  route({
    method: 'PATCH',
    url: '/accounts/:accountId',
    roles: ['owner'],
    params: idParam('accountId'),
    body: AccountUpdate,
    response: Account,
    handler: ({ domain: ctx, params, body }) => domain.updateAccount(ctx, params.accountId, body),
  });

  route({
    method: 'PUT',
    url: '/accounts/:accountId/publishing-mode',
    roles: ['owner'],
    params: idParam('accountId'),
    body: PublishingModeChange,
    response: Account,
    handler: ({ domain: ctx, params, body }) =>
      domain.setPublishingMode(ctx, params.accountId, body),
  });

  route({
    method: 'GET',
    url: '/niches',
    roles: READ_ALL,
    query: z.object({ status: NicheStatus.optional(), ...pageQuery }),
    response: NichePage,
    handler: ({ query }) => domain.listNiches(pool, query),
  });

  route({
    method: 'POST',
    url: '/niches',
    roles: ['owner', 'reviewer'],
    body: NicheInput,
    response: Niche,
    status: 201,
    handler: ({ domain: ctx, body }) => domain.createNiche(ctx, body),
  });

  route({
    method: 'PATCH',
    url: '/niches/:nicheId',
    roles: ['owner', 'reviewer'],
    params: idParam('nicheId'),
    body: NicheUpdate,
    response: Niche,
    handler: ({ domain: ctx, params, body }) => domain.updateNiche(ctx, params.nicheId, body),
  });

  route({
    method: 'GET',
    url: '/capabilities',
    roles: READ_ALL,
    query: z.object({
      market: MarketCode.optional(),
      accountId: z.uuid().optional(),
      provider: z.string().optional(),
    }),
    response: CapabilityPage,
    handler: ({ query }) => domain.listCapabilities(pool, query),
  });

  route({
    method: 'GET',
    url: '/controls',
    roles: READ_ALL,
    response: ControlSwitchPage,
    handler: () => domain.listControls(pool),
  });

  route({
    method: 'PUT',
    url: '/controls',
    roles: ['owner'],
    body: ControlSwitchInput,
    response: ControlSwitch,
    handler: ({ domain: ctx, body }) => domain.setControl(ctx, body),
  });
}
