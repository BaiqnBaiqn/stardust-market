/**
 * The HTTP API. Amounts cross the wire as decimal strings of whole units: msd for Stardust,
 * micro-units for USDC and prices.
 *
 * The web app proxies /api to this server, so the session cookie is first-party. As a second
 * guard against cross-site requests, anything that changes state must be JSON and, when the
 * browser sends an Origin header, must come from our own origin.
 */
import cookie from '@fastify/cookie';
import rateLimit from '@fastify/rate-limit';
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';
import { z, ZodError } from 'zod';
import type { Bid } from '@sm/core';
import { InsufficientUsdc, issueWithdrawal, type Vault } from '../chain/vault';
import { INTERVALS } from '../config';
import type { Db } from '../db/client';
import { EngineError, type Engine } from '../engine';
import type { GameApi } from '../game/client';
import { haltState } from '../halts';
import { createIntent, DepositError } from '../hub/deposits';
import { requestWithdrawal, WithdrawalError } from '../hub/sender';
import { InsufficientBalance } from '../ledger';
import type { MarketInfo } from '../market-info';
import { isAddress } from 'viem';
import { parseSiweMessage } from 'viem/siwe';
import { clientKey, FixedWindowLimiter } from './limiter';
import { NONCE_COOKIE, newNonce, newSession, readSession, SESSION_COOKIE, SESSION_TTL_S, verifySignIn } from './auth';
import { safeError } from '../log';

export interface ServerDeps {
  db: Db;
  engine: Engine;
  game: GameApi;
  market: MarketInfo;
  vault: Vault;
  config: {
    sessionSecret: string;
    siteDomain: string;
    webOrigin: string;
    chainId: number;
    feeBps: bigint;
    secureCookies: boolean;
    /** How many reverse proxies sit in front of this server. Only that many forwarded hops are trusted. */
    trustedProxyHops?: number;
    /** Ceiling per client address across all wallets. Wallets are free to create, so the per-wallet limit alone is not enough. */
    ipRateLimitPerMinute?: number;
  };
  /** How the chain mirror is doing, for the page. Absent in tests that have no mirror. */
  chainState?: () => 'ok' | 'limited' | 'behind';
  now?: () => Date;
}

class HttpError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

const intString = z.string().regex(/^\d{1,40}$/, 'must be a whole number given as a string');
const hexString = z.string().regex(/^0x[0-9a-fA-F]+$/);
const address = z.string().regex(/^0x[0-9a-fA-F]{40}$/);

const orderSchema = z.discriminatedUnion('side', [
  z.object({ side: z.literal('ask'), msd: intString, priceMicro: intString, ioc: z.boolean().optional() }),
  z.object({
    side: z.literal('bid'),
    ioc: z.boolean().optional(),
    sig: hexString.length(132),
    bid: z.object({ buyer: address, maxMsd: intString, priceMicro: intString, expiry: intString, nonce: intString }),
  }),
]);

const MAX_STREAMS_PER_CLIENT = 8;
const MAX_STREAMS = 2_000;
/** A wallet the game refused is looked up again at sign-in, but no more often than this. */
const ELIGIBILITY_RECHECK_MS = 60_000;
/** How long the health check waits for the database before answering 503. */
const HEALTH_TIMEOUT_MS = 3_000;

const ENGINE_STATUS: Partial<Record<EngineError['code'], number>> = { HALTED: 503, CLOSED: 503, NOT_FOUND: 404 };

export async function buildServer(deps: ServerDeps): Promise<FastifyInstance> {
  const { db, engine, game, market, vault, config } = deps;
  const now = deps.now ?? (() => new Date());
  // Trusting every X-Forwarded-For hop would let a client pick its own rate-limit identity.
  const hops = config.trustedProxyHops ?? 0;
  const app = Fastify({ trustProxy: (_address: string, hop: number) => hop < hops, bodyLimit: 16 * 1024 });

  await app.register(cookie);
  // Signed-in requests are limited per wallet, since users can share a proxy's address.
  await app.register(rateLimit, {
    max: 300,
    timeWindow: '1 minute',
    keyGenerator: (req) => readSession(config.sessionSecret, req.cookies?.[SESSION_COOKIE], now()) ?? `ip:${clientKey(req.ip)}`,
  });

  // A second, coarser limit per client address across all wallets.
  const ipLimiter = new FixedWindowLimiter(config.ipRateLimitPerMinute ?? 1200, 60_000);
  app.addHook('onRequest', async (req) => {
    if (!ipLimiter.hit(clientKey(req.ip), Date.now())) throw new HttpError(429, 'RATE_LIMITED', 'Too many requests; slow down');
  });

  const cookieOpts = { httpOnly: true, sameSite: 'lax' as const, secure: config.secureCookies, path: '/' };

  app.setErrorHandler((err: any, _req, reply) => {
    if (err instanceof HttpError) return reply.code(err.status).send({ error: { code: err.code, message: err.message } });
    if (err instanceof ZodError) {
      const issue = err.issues[0];
      return reply.code(400).send({ error: { code: 'BAD_REQUEST', message: `${issue?.path.join('.') || 'body'}: ${issue?.message}` } });
    }
    if (err instanceof EngineError) {
      return reply.code(ENGINE_STATUS[err.code] ?? 400).send({ error: { code: err.code, message: err.message } });
    }
    if (err instanceof WithdrawalError) return reply.code(400).send({ error: { code: 'BAD_REQUEST', message: err.message } });
    if (err instanceof DepositError) return reply.code(400).send({ error: { code: 'BAD_REQUEST', message: err.message } });
    if (err instanceof InsufficientBalance) {
      return reply.code(400).send({ error: { code: 'INSUFFICIENT', message: 'Not enough Stardust on the venue' } });
    }
    if (err instanceof InsufficientUsdc) {
      return reply.code(400).send({ error: { code: 'INSUFFICIENT', message: 'Not enough USDC available in the vault' } });
    }
    if (typeof err.statusCode === 'number' && err.statusCode < 500) {
      return reply.code(err.statusCode).send({ error: { code: 'BAD_REQUEST', message: err.message } });
    }
    app.log.error(err);
    console.error('[api] unhandled error', err);
    return reply.code(500).send({ error: { code: 'INTERNAL', message: 'Something went wrong' } });
  });

  // Reject cross-origin attempts to change state.
  app.addHook('onRequest', async (req) => {
    if (req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS') return;
    const origin = req.headers.origin;
    if (origin && origin !== config.webOrigin) throw new HttpError(403, 'FORBIDDEN', 'Cross-origin request refused');
  });

  function sessionAddress(req: FastifyRequest): string {
    const who = readSession(config.sessionSecret, req.cookies[SESSION_COOKIE], now());
    if (!who) throw new HttpError(401, 'UNAUTHORIZED', 'Sign in first');
    return who;
  }

  /**
   * Asks the game whether this wallet can receive Stardust, at most every ten minutes.
   *
   * `atSignIn` shortens that for a wallet the game refused last time: a player who has just
   * confirmed their wallet in the game signs in again and should not wait ten minutes. A wallet
   * known to be eligible is not looked up again at sign-in. Every lookup goes through the hub's
   * one game session, which also carries the sends, so sign-ins must not be able to drive it.
   */
  async function eligibility(who: string, atSignIn = false): Promise<{ eligible: boolean; label: string | null }> {
    const rows = await db.query<{ eligible: boolean; label: string | null; eligibility_checked_at: Date | null }>(
      'select eligible, label, eligibility_checked_at from users where address = $1',
      [who],
    );
    const user = rows[0];
    const age = user?.eligibility_checked_at ? now().getTime() - user.eligibility_checked_at.getTime() : Infinity;
    const ttl = atSignIn && user && !user.eligible ? ELIGIBILITY_RECHECK_MS : INTERVALS.eligibilityTtl;
    if (user && age < ttl) return { eligible: user.eligible, label: user.label };
    try {
      const result = await game.lookup(who);
      const eligible = result.ok;
      const label = result.ok ? result.label : result.message;
      await db.query(
        `insert into users (address, eligible, label, eligibility_checked_at) values ($1, $2, $3, $4)
         on conflict (address) do update set eligible = $2, label = $3, eligibility_checked_at = $4`,
        [who, eligible, label, now()],
      );
      return { eligible, label };
    } catch (err) {
      // The game is unreachable: keep the last known answer rather than lock everyone out.
      console.warn('[api] eligibility lookup failed', safeError(err));
      return { eligible: user?.eligible ?? false, label: user?.label ?? null };
    }
  }

  async function requireEligible(who: string): Promise<void> {
    const { eligible, label } = await eligibility(who);
    if (!eligible) {
      throw new HttpError(403, 'NOT_ELIGIBLE', label ?? 'Confirm your wallet in Onchain Heroes before trading here');
    }
  }

  async function marketView() {
    const snap = market.snapshot;
    const halted = await haltState(db);
    const { asks, bids } = engine.depth(50);
    const level = ([price, msd]: [bigint, bigint]) => [price.toString(), msd.toString()];
    return {
      status: engine.isClosed ? 'closed' : halted.halted ? 'halted' : 'open',
      asks: asks.map(level),
      bids: bids.map(level),
      finalAt: snap?.finalAt.toISOString() ?? null,
      tradingStopsAt: snap?.tradingStopsAt.toISOString() ?? null,
      converterMsdPerCapsule: snap?.converterMsdPerCapsule.toString() ?? null,
      hubAddress: game.address,
      vaultAddress: vault.address,
      chainId: config.chainId,
      feeBps: config.feeBps.toString(),
      chain: deps.chainState?.() ?? 'ok',
    };
  }

  // ------------------------------------------------------------------ health

  // For the host's health check and an outside monitor. No session, and nothing an outsider
  // should not see: whether the process and its database answer, and the same open / halted /
  // closed the market view already shows. Never the reason for a halt, an address or a balance.
  app.get('/health', async (_req, reply) => {
    let timer: NodeJS.Timeout | undefined;
    try {
      const halted = await Promise.race([
        haltState(db),
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => reject(new Error('the database did not answer in time')), HEALTH_TIMEOUT_MS);
        }),
      ]);
      return { ok: true, status: engine.isClosed ? 'closed' : halted.halted ? 'halted' : 'open' };
    } catch (err) {
      console.error('[health] database check failed:', safeError(err));
      return reply.code(503).send({ ok: false });
    } finally {
      clearTimeout(timer);
    }
  });

  // ----------------------------------------------------------------- sign-in

  app.get('/api/auth/nonce', async (_req, reply) => {
    const { nonce, cookie: sealed } = newNonce(config.sessionSecret, now());
    reply.setCookie(NONCE_COOKIE, sealed, { ...cookieOpts, maxAge: 600 });
    return { nonce };
  });

  app.post('/api/auth/verify', { config: { rateLimit: { max: 20, timeWindow: '1 minute' } } }, async (req, reply) => {
    const body = z.object({ message: z.string().max(2000), signature: hexString.length(132) }).parse(req.body);
    const who = await verifySignIn(body.message, body.signature as `0x${string}`, {
      secret: config.sessionSecret,
      siteDomain: config.siteDomain,
      chainId: config.chainId,
      nonceCookie: req.cookies[NONCE_COOKIE],
      now: now(),
    });
    if (!who) throw new HttpError(401, 'UNAUTHORIZED', 'Sign-in could not be verified');
    // A nonce signs in once. The nonce cookie alone cannot enforce that: clearing it only asks
    // the browser to forget it, and a captured message and cookie would work again.
    const nonce = parseSiweMessage(body.message).nonce!;
    await db.query('delete from used_nonces where expires_at < $1', [now()]);
    const fresh = await db.query(
      'insert into used_nonces (nonce, expires_at) values ($1, $2) on conflict (nonce) do nothing returning nonce',
      [nonce, new Date(now().getTime() + 15 * 60_000)],
    );
    if (fresh.length !== 1) throw new HttpError(401, 'UNAUTHORIZED', 'Sign-in could not be verified');
    reply.clearCookie(NONCE_COOKIE, cookieOpts);
    reply.setCookie(SESSION_COOKIE, newSession(config.sessionSecret, who, now()), { ...cookieOpts, maxAge: SESSION_TTL_S });
    await eligibility(who, true);
    return { address: who };
  });

  app.post('/api/auth/logout', async (_req, reply) => {
    reply.setCookie(SESSION_COOKIE, '', { ...cookieOpts, maxAge: 0 });
    return { ok: true };
  });

  // ----------------------------------------------------------------- account

  app.get('/api/me', async (req) => {
    const who = sessionAddress(req);
    const { eligible, label } = await eligibility(who);
    const [user, stardust, usdc] = await Promise.all([
      db.query<{ auto_withdraw: boolean }>('select auto_withdraw from users where address = $1', [who]),
      db.query<{ free_msd: string; reserved_msd: string; pending_msd: string; sending_msd: string }>(
        'select free_msd, reserved_msd, pending_msd, sending_msd from stardust_accounts where address = $1',
        [who],
      ),
      db.query<{ vault_micro: string; hold_micro: string; withdraw_pending: boolean; frozen: boolean }>(
        'select vault_micro, hold_micro, withdraw_pending, frozen from usdc_accounts where address = $1',
        [who],
      ),
    ]);
    return {
      address: who,
      eligible,
      label: eligible ? label : null,
      eligibilityMessage: eligible ? null : label,
      autoWithdraw: user[0]?.auto_withdraw ?? true,
      stardust: {
        free: stardust[0]?.free_msd ?? '0',
        reserved: stardust[0]?.reserved_msd ?? '0',
        pending: stardust[0]?.pending_msd ?? '0',
        sending: stardust[0]?.sending_msd ?? '0',
      },
      usdc: {
        vault: usdc[0]?.vault_micro ?? '0',
        hold: usdc[0]?.hold_micro ?? '0',
        withdrawPending: usdc[0]?.withdraw_pending ?? false,
        frozen: usdc[0]?.frozen ?? false,
      },
    };
  });

  app.patch('/api/me', async (req) => {
    const who = sessionAddress(req);
    const body = z.object({ autoWithdraw: z.boolean() }).parse(req.body);
    await db.query(
      `insert into users (address, auto_withdraw) values ($1, $2) on conflict (address) do update set auto_withdraw = $2`,
      [who, body.autoWithdraw],
    );
    return { autoWithdraw: body.autoWithdraw };
  });

  // ------------------------------------------------------------------ market

  app.get('/api/market', async () => marketView());

  // Open streams are rationed: a few per client, and a ceiling overall. The page falls back to
  // polling when refused. However many are open, a change to the book costs one view and one
  // read of the database: the view is built once and the same bytes go to every stream. (One
  // view per stream would put thousands of queries on a pool of ten connections at every order.)
  const streams = new Map<string, number>();
  const listeners = new Set<import('node:http').ServerResponse>();
  let pending: NodeJS.Timeout | null = null;
  const broadcast = async () => {
    pending = null;
    if (listeners.size === 0) return;
    let frame: string;
    try {
      frame = `event: market\ndata: ${JSON.stringify(await marketView())}\n\n`;
    } catch (err) {
      console.error('[stream] could not build the market view:', safeError(err));
      return;
    }
    for (const res of listeners) {
      try {
        res.write(frame);
      } catch {
        /* client went away */
      }
    }
  };
  const schedule = () => {
    if (listeners.size > 0) pending ??= setTimeout(() => void broadcast(), 100);
  };
  const offChange = engine.onChange(schedule);
  // Also sent on a timer, so a stream sees a halt or the wind-down without a change to the book.
  const heartbeat = setInterval(schedule, 15_000);
  heartbeat.unref();
  app.addHook('onClose', async () => {
    offChange();
    clearInterval(heartbeat);
    if (pending) clearTimeout(pending);
    for (const res of listeners) res.end();
  });

  app.get('/api/stream', async (req, reply) => {
    const key = clientKey(req.ip);
    const mine = streams.get(key) ?? 0;
    if (mine >= MAX_STREAMS_PER_CLIENT || listeners.size >= MAX_STREAMS) throw new HttpError(429, 'RATE_LIMITED', 'Too many live connections');
    streams.set(key, mine + 1);
    reply.hijack();
    const res = reply.raw;
    listeners.add(res);
    req.raw.on('close', () => {
      const left = (streams.get(key) ?? 1) - 1;
      if (left <= 0) streams.delete(key);
      else streams.set(key, left);
      listeners.delete(res);
    });
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache, no-transform', connection: 'keep-alive', 'x-accel-buffering': 'no' });
    // A new stream gets the view as it stands; after that it shares the broadcasts.
    try {
      res.write(`event: market\ndata: ${JSON.stringify(await marketView())}\n\n`);
    } catch {
      /* client went away, or the view could not be built: the next broadcast tries again */
    }
  });

  // ------------------------------------------------------------------- funds

  app.post('/api/deposits', async (req) => {
    const who = sessionAddress(req);
    const body = z.object({ msd: intString }).parse(req.body);
    if (engine.isClosed) throw new HttpError(503, 'CLOSED', 'Deposits have closed');
    await requireEligible(who);
    const intent = await createIntent(db, who, BigInt(body.msd), now(), market.snapshot?.tradingStopsAt);
    return { id: intent.id, tagMsd: intent.tagMsd.toString(), hubAddress: game.address, expiresAt: intent.expiresAt.toISOString() };
  });

  app.get('/api/deposits', async (req) => {
    const who = sessionAddress(req);
    const rows = await db.query<{ id: string; requested_msd: string; tag_msd: string; status: string; expires_at: Date }>(
      `select id, requested_msd, tag_msd, status, expires_at from deposit_intents where address = $1 order by created_at desc limit 20`,
      [who],
    );
    return {
      deposits: rows.map((r) => ({
        id: r.id,
        requestedMsd: r.requested_msd,
        tagMsd: r.tag_msd,
        status: r.status === 'open' && r.expires_at.getTime() < now().getTime() ? 'expired' : r.status,
        expiresAt: r.expires_at.toISOString(),
      })),
    };
  });

  // Withdrawals stay available to everyone, eligible or not, halted or not.
  app.post('/api/withdrawals/stardust', async (req) => {
    const who = sessionAddress(req);
    const body = z.object({ msd: intString }).parse(req.body);
    const msd = BigInt(body.msd);
    if (msd <= 0n) throw new HttpError(400, 'BAD_REQUEST', 'Amount must be positive');
    return { sendId: await requestWithdrawal(db, who, msd) };
  });

  app.get('/api/withdrawals', async (req) => {
    const who = sessionAddress(req);
    const rows = await db.query<{ id: string; msd: string; kind: string; status: string; error: string | null; created_at: Date }>(
      `select id, msd, kind, status, error, created_at from sends where address = $1 and kind <> 'fee' order by seq desc limit 20`,
      [who],
    );
    return { withdrawals: rows.map((r) => ({ id: r.id, msd: r.msd, kind: r.kind, status: r.status, error: r.error, createdAt: r.created_at.toISOString() })) };
  });

  app.post('/api/withdrawals/usdc', { config: { rateLimit: { max: 20, timeWindow: '1 minute' } } }, async (req) => {
    const who = sessionAddress(req);
    const body = z.object({ amount: intString }).parse(req.body);
    const amount = BigInt(body.amount);
    if (amount <= 0n) throw new HttpError(400, 'BAD_REQUEST', 'Amount must be positive');
    const w = await issueWithdrawal(db, vault, who, amount, now());
    return { amount: w.amount.toString(), nonce: w.nonce.toString(), deadline: w.deadline.toString(), sig: w.sig };
  });

  // ------------------------------------------------------------------ orders

  app.post('/api/orders', async (req) => {
    const who = sessionAddress(req);
    const body = orderSchema.parse(req.body);
    await requireEligible(who);
    if (body.side === 'ask') {
      const res = await engine.placeAsk({ address: who, msd: BigInt(body.msd), priceMicro: BigInt(body.priceMicro), ioc: body.ioc }, now());
      return { orderId: res.orderId, fills: res.fills.map((f) => ({ msd: f.msd.toString(), priceMicro: f.priceMicro.toString() })) };
    }
    // Strict form only: an address whose capitals do not match its checksum is a typo or a trick.
    if (!isAddress(body.bid.buyer)) throw new HttpError(400, 'BAD_REQUEST', 'bid.buyer is not a valid address');
    const bid: Bid = {
      buyer: body.bid.buyer as `0x${string}`,
      maxMsd: BigInt(body.bid.maxMsd),
      priceMicro: BigInt(body.bid.priceMicro),
      expiry: BigInt(body.bid.expiry),
      nonce: BigInt(body.bid.nonce),
    };
    const res = await engine.placeBid({ address: who, bid, sig: body.sig as `0x${string}`, ioc: body.ioc }, now());
    return { orderId: res.orderId, fills: res.fills.map((f) => ({ msd: f.msd.toString(), priceMicro: f.priceMicro.toString() })) };
  });

  app.delete('/api/orders/:id', async (req) => {
    const who = sessionAddress(req);
    const { id } = z.object({ id: z.string().uuid() }).parse(req.params);
    await engine.cancel(id, who);
    return { ok: true };
  });

  app.get('/api/orders', async (req) => {
    const who = sessionAddress(req);
    const rows = await db.query<{ id: string; side: string; status: string; msd: string; filled_msd: string; price_micro: string; ioc: boolean; created_at: Date }>(
      // Every open order, then the newest finished ones. Taking only the newest of all would
      // hide an open order behind later ones, leaving its owner no way to see or cancel it.
      `(select id, side, status, msd, filled_msd, price_micro, ioc, created_at, seq from orders
         where address = $1 and status = 'open' order by seq desc limit 500)
       union all
       (select id, side, status, msd, filled_msd, price_micro, ioc, created_at, seq from orders
         where address = $1 and status <> 'open' order by seq desc limit 50)
       order by seq desc`,
      [who],
    );
    return {
      orders: rows.map((r) => ({
        id: r.id, side: r.side, status: r.status, msd: r.msd, filledMsd: r.filled_msd, priceMicro: r.price_micro, ioc: r.ioc,
        createdAt: r.created_at.toISOString(),
      })),
    };
  });

  app.get('/api/fills', async (req) => {
    const who = sessionAddress(req);
    const rows = await db.query<{ id: string; buyer: string; msd: string; price_micro: string; cost_micro: string; status: string; tx_hash: string | null; created_at: Date }>(
      `select id, buyer, msd, price_micro, cost_micro, status, tx_hash, created_at from fills
       where buyer = $1 or seller = $1 order by created_at desc, id limit 50`,
      [who],
    );
    return {
      fills: rows.map((r) => ({
        id: r.id, side: r.buyer === who ? 'buy' : 'sell', msd: r.msd, priceMicro: r.price_micro, costMicro: r.cost_micro,
        status: r.status, txHash: r.tx_hash, createdAt: r.created_at.toISOString(),
      })),
    };
  });

  return app;
}
