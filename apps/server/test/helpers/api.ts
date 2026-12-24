import type { FastifyInstance } from 'fastify';
import type { PrivateKeyAccount } from 'viem/accounts';
import { createSiweMessage } from 'viem/siwe';
import { buildServer, type ServerDeps } from '../../src/api/server';
import type { Db } from '../../src/db/client';
import { Engine } from '../../src/engine';
import { MarketInfo } from '../../src/market-info';
import { FakeGame } from './fake-game';
import { TEST_CHAIN_ID, TEST_VAULT } from './bids';

export const SITE_DOMAIN = 'market.test';
export const WEB_ORIGIN = 'https://market.test';

export interface TestApp {
  app: FastifyInstance;
  engine: Engine;
  game: FakeGame;
  market: MarketInfo;
  now: { value: Date };
}

export async function buildTestApp(db: Db, overrides: Partial<ServerDeps> = {}, configOverrides: Partial<ServerDeps['config']> = {}): Promise<TestApp> {
  const game = new FakeGame();
  const engine = await Engine.start(db, { chainId: TEST_CHAIN_ID, vault: TEST_VAULT, hourlyCapMicro: 10_000_000_000n });
  const market = new MarketInfo(6 * 3_600_000);
  await market.refresh(db, game);
  const now = { value: new Date('2026-12-20T12:00:00.000Z') };
  const app = await buildServer({
    db,
    engine,
    game,
    market,
    vault: {
      address: TEST_VAULT,
      chainId: TEST_CHAIN_ID,
      signWithdrawal: async () => `0x${'ab'.repeat(65)}` as const,
    } as any,
    config: { sessionSecret: 's'.repeat(48), siteDomain: SITE_DOMAIN, webOrigin: WEB_ORIGIN, chainId: TEST_CHAIN_ID, feeBps: 50n, secureCookies: false, ...configOverrides },
    now: () => now.value,
    ...overrides,
  });
  return { app, engine, game, market, now };
}

function cookieHeader(res: { cookies: { name: string; value: string }[] }, existing = ''): string {
  const jar = new Map(existing.split('; ').filter(Boolean).map((c) => c.split('=') as [string, string]));
  for (const c of res.cookies) jar.set(c.name, c.value);
  return [...jar].map(([k, v]) => `${k}=${v}`).join('; ');
}

/** Signs in as `account` and returns the Cookie header to send with later requests. */
export async function signIn(t: TestApp, account: PrivateKeyAccount, opts: { domain?: string; chainId?: number } = {}): Promise<string> {
  const nonceRes = await t.app.inject({ method: 'GET', url: '/api/auth/nonce' });
  let cookie = cookieHeader(nonceRes as any);
  const message = createSiweMessage({
    address: account.address,
    chainId: opts.chainId ?? TEST_CHAIN_ID,
    domain: opts.domain ?? SITE_DOMAIN,
    nonce: nonceRes.json().nonce,
    uri: WEB_ORIGIN,
    version: '1',
    issuedAt: t.now.value,
  });
  const signature = await account.signMessage({ message });
  const res = await t.app.inject({ method: 'POST', url: '/api/auth/verify', headers: { cookie }, payload: { message, signature } });
  if (res.statusCode !== 200) throw Object.assign(new Error(`sign-in failed: ${res.body}`), { statusCode: res.statusCode });
  cookie = cookieHeader(res as any, cookie);
  return cookie;
}
