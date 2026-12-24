/**
 * Process entry point: one process owns the order book, the hub game account, the settlement
 * key and the HTTP API. Run exactly one instance.
 */
import { FEE_BPS } from '@sm/core';
import { createAlerter, LoopWatch, LowBalanceWatch, windDownAnnouncer } from './alerts';
import { buildServer } from './api/server';
import { MirrorWatch } from './chain/mirror-watch';
import { settlePending } from './chain/settler';
import { Vault } from './chain/vault';
import { INTERVALS, loadConfig } from './config';
import { createDb } from './db/client';
import { Engine } from './engine';
import { GameClient, GameSchemaError } from './game/client';
import { halt, onHalt } from './halts';
import { pollDeposits } from './hub/deposits';
import { enqueueFeeSweep, processNextSend } from './hub/sender';
import { every } from './loop';
import { MarketInfo } from './market-info';
import { reconcile, reconcileUsdc } from './reconcile';
import { checkWindDown } from './winddown';
import { safeError } from './log';

const cfg = loadConfig();
const db = await createDb(cfg.DATABASE_URL);

// Alerts to the operator. Set up first, so that a halt during start-up is reported too.
const alerter = createAlerter({ url: cfg.ALERT_WEBHOOK_URL });
if (!cfg.ALERT_WEBHOOK_URL) console.warn('[main] ALERT_WEBHOOK_URL is not set: halts and failures will only be logged');
onHalt((reason) => alerter.send(`trading halted. ${reason}`));

// Exactly one server may run against a database: two would each send the same queued Stardust.
// A deploy starts the new copy before the old one has gone, so wait for it rather than give up.
const LOCK_WAIT_MS = 120_000;
for (let waited = 0; ; waited += 2_000) {
  const held = await db.exclusive((reason) => {
    console.error(`[main] lost the single-server lock (${reason}); exiting`);
    process.exit(1);
  });
  if (held) break;
  if (waited >= LOCK_WAIT_MS) {
    console.error('[main] another server is running against this database; exiting');
    process.exit(1);
  }
  if (waited === 0) console.log('[main] another server holds the lock; waiting for it to stop');
  await new Promise((r) => setTimeout(r, 2_000));
}

const game = new GameClient({ baseUrl: cfg.GAME_BASE_URL, privateKey: cfg.HUB_PRIVATE_KEY as `0x${string}` });
await game.login();
if (cfg.HUB_USERNAME) await game.ensureRegistered(cfg.HUB_USERNAME);
console.log(`[main] hub game account ${game.address}`);

const vault = new Vault({
  rpcUrl: cfg.BASE_RPC_URL,
  address: cfg.VAULT_ADDRESS as `0x${string}`,
  operatorKey: cfg.OPERATOR_PRIVATE_KEY as `0x${string}`,
  chainId: cfg.CHAIN_ID,
  startBlock: cfg.VAULT_START_BLOCK,
  logChunk: cfg.LOG_CHUNK_BLOCKS,
  confirmations: cfg.CONFIRMATION_BLOCKS,
});
console.log(`[main] vault ${vault.address} on chain ${cfg.CHAIN_ID}, operator ${vault.operator.address}`);

const engine = await Engine.start(db, {
  chainId: cfg.CHAIN_ID,
  vault: vault.address,
  hourlyCapMicro: cfg.HOURLY_SETTLE_CAP,
  restingBidsEnabled: cfg.RESTING_BIDS_ENABLED,
  bidFilledMsd: (digest) => vault.filledMsd(digest),
});

const market = new MarketInfo(cfg.WINDDOWN_LEAD_HOURS * 3_600_000);
await market.refresh(db, game);

const mirrorWatch = new MirrorWatch(new Date());
const loopWatch = new LoopWatch(alerter);
const onError = async (name: string, err: unknown) => {
  console.error(`[loop:${name}]`, safeError(err));
  loopWatch.failed(name, err);
  if (name === 'chain') mirrorWatch.failed(err);
  // The game answering in a shape we do not understand means our assumptions may be stale.
  if (err instanceof GameSchemaError) await halt(db, `Game API changed shape (${name}): ${err.message}`);
};
/** A background loop whose failures are logged and, when they keep coming, reported. */
const loop = (name: string, ms: number, fn: () => Promise<number | void>) =>
  every(
    name,
    ms,
    async () => {
      const wait = await fn();
      loopWatch.ok(name);
      return wait;
    },
    onError,
  );

const lowEth = new LowBalanceWatch(alerter, cfg.OPERATOR_MIN_ETH, vault.operator.address);
const announceWindDown = windDownAnnouncer(db, alerter);

const stops = [
  loop('deposits', INTERVALS.deposits, async () => void (await pollDeposits(db, game, new Date()))),

  loop('sends', INTERVALS.sends, async () => (await processNextSend(db, game, new Date())).retryAfterMs),

  loop('chain', INTERVALS.chain, async () => {
    await vault.syncEvents(db, {
      async onDeposited() {},
      async onWithdrawn() {},
      // Funds under a pending slow withdrawal can leave without us, so they cannot back bids.
      async onWithdrawRequested(user) {
        const cancelled = await engine.cancelAllBids(user);
        if (cancelled > 0) console.log(`[chain] cancelled ${cancelled} bids of ${user} (slow withdrawal requested)`);
      },
      // Nothing can settle against a bid its buyer has cancelled in the contract.
      async onBidCancelled(digest, buyer) {
        const cancelled = await engine.cancelBidByDigest(digest);
        if (cancelled > 0) console.log(`[chain] cancelled a bid of ${buyer} (cancelled on-chain)`);
      },
    });
    mirrorWatch.caughtUp(new Date());
    await vault.expireWithdrawals(db, new Date());
  }),

  // Its own loop, so it still runs when the mirror itself is failing or stuck.
  loop('mirror-watch', INTERVALS.mirrorWatch, async () => void (await mirrorWatch.check(db, new Date()))),

  // Whatever the two cancellations above, or the one after a failed settlement, missed because
  // the process stopped or a later step threw.
  loop('unbacked-bids', INTERVALS.unbackedBids, async () => {
    const cancelled = await engine.cancelUnbackedBids();
    if (cancelled > 0) console.log(`[engine] cancelled ${cancelled} bids of buyers with a withdrawal pending or a frozen account`);
  }),

  loop('operator-eth', INTERVALS.operatorEth, async () => lowEth.check(await vault.operatorEthBalance())),

  loop('settlement', INTERVALS.settlement, async () => {
    const result = await settlePending(db, vault, new Date(), { stardustFeeBps: FEE_BPS });
    for (const buyer of result.failedBuyers) await engine.cancelAllBids(buyer);
  }),

  loop('reconcile', INTERVALS.reconcile, async () => void (await reconcile(db, game))),

  loop('usdc-reconcile', INTERVALS.usdcReconcile, async () => void (await reconcileUsdc(db, vault))),

  loop('game-state', INTERVALS.gameState, async () => void (await market.refresh(db, game))),

  loop('bid-expiry', INTERVALS.bidExpiry, async () => void (await engine.cancelExpiringBids(new Date()))),

  loop('fee-sweep', INTERVALS.feeSweep, async () => void (await enqueueFeeSweep(db, cfg.OWNER_GAME_ADDRESS.toLowerCase()))),

  loop('wind-down', INTERVALS.windDown, async () => {
    const status = await checkWindDown(db, engine, game, market, { ownerGameAddress: cfg.OWNER_GAME_ADDRESS.toLowerCase() }, new Date());
    await announceWindDown(status);
  }),
];

const app = await buildServer({
  chainState: () => mirrorWatch.state(new Date()),
  db,
  engine,
  game,
  market,
  vault,
  config: {
    sessionSecret: cfg.SESSION_SECRET,
    siteDomain: cfg.SITE_DOMAIN,
    webOrigin: cfg.WEB_ORIGIN,
    chainId: cfg.CHAIN_ID,
    feeBps: FEE_BPS,
    secureCookies: cfg.WEB_ORIGIN.startsWith('https://'),
    trustedProxyHops: cfg.TRUSTED_PROXY_HOPS,
  },
});
// '::' accepts both IPv6 and IPv4. The host's private network, which the website uses to reach
// this server, is IPv6.
await app.listen({ host: '::', port: cfg.PORT });
console.log(`[main] listening on :${cfg.PORT}`);

let shuttingDown = false;
const shutdown = async () => {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log('[main] shutting down');
  // A step that hangs must not keep the lock from the next server for ever.
  setTimeout(() => {
    console.error('[main] shutdown took too long; exiting');
    process.exit(1);
  }, 25_000).unref();
  // Let any step that is under way finish, a Stardust send above all, before the database closes.
  await Promise.all(stops.map((stop) => stop()));
  await app.close();
  await db.close();
  process.exit(0);
};
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
