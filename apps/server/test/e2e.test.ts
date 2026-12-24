/**
 * The whole market on one machine: a private chain with the real vault, an in-memory database,
 * a stand-in for the game, and the HTTP API driven the way the web app drives it. Set
 * E2E_WEB_PORT (with the web app built against API port 18080 and started on that port) to send
 * every request through the web app's proxy instead of straight at the API.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { PrivateKeyAccount } from 'viem/accounts';
import { createSiweMessage } from 'viem/siwe';
import { foundry } from 'viem/chains';
import { costMicro, vaultAbi, type Bid } from '@sm/core';
import { buildServer } from '../src/api/server';
import { settlePending } from '../src/chain/settler';
import type { Db } from '../src/db/client';
import { Engine } from '../src/engine';
import { pollDeposits } from '../src/hub/deposits';
import { processNextSend } from '../src/hub/sender';
import { ledgerTotal } from '../src/ledger';
import { MarketInfo } from '../src/market-info';
import { mockUsdcAbi, startChain, type Chain } from './helpers/anvil';
import { memoryDb } from './helpers/db';
import { FakeGame } from './helpers/fake-game';

const WEB_PORT = process.env.E2E_WEB_PORT ? Number(process.env.E2E_WEB_PORT) : null;
const noop = { async onDeposited() {}, async onWithdrawn() {}, async onWithdrawRequested() {} };

let chain: Chain;
let db: Db;
let game: FakeGame;
let app: Awaited<ReturnType<typeof buildServer>>;
let base: string;
let origin: string;

/** A browser session: keeps cookies and sends our own Origin, as a page on the site would. */
function session() {
  const jar = new Map<string, string>();
  return async function call<T = any>(method: string, path: string, body?: unknown): Promise<T> {
    const res = await fetch(`${base}/api${path}`, {
      method,
      headers: {
        origin,
        cookie: [...jar].map(([k, v]) => `${k}=${v}`).join('; '),
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    for (const c of res.headers.getSetCookie()) {
      const [pair] = c.split(';');
      const eq = pair!.indexOf('=');
      jar.set(pair!.slice(0, eq), pair!.slice(eq + 1));
    }
    const json = await res.json();
    if (!res.ok) throw new Error(`${method} ${path} -> ${res.status} ${JSON.stringify(json)}`);
    return json as T;
  };
}

async function signIn(call: ReturnType<typeof session>, account: PrivateKeyAccount) {
  const { nonce } = await call('GET', '/auth/nonce');
  const message = createSiweMessage({
    address: account.address, chainId: foundry.id, domain: new URL(origin).host, nonce, uri: origin, version: '1', issuedAt: new Date(),
  });
  await call('POST', '/auth/verify', { message, signature: await account.signMessage({ message }) });
}

beforeAll(async () => {
  chain = await startChain();
  db = await memoryDb();
  game = new FakeGame();
  game.gameState.finalAt = new Date(Date.now() + 7 * 86_400_000);
  game.gameState.closesAt = new Date(Date.now() + 8 * 86_400_000);
  const engine = await Engine.start(db, { chainId: chain.chainId, vault: chain.vaultAddress, hourlyCapMicro: 10_000_000_000n });
  const market = new MarketInfo(6 * 3_600_000);
  await market.refresh(db, game);

  const apiPort = WEB_PORT ? 18080 : 0;
  origin = WEB_PORT ? `http://127.0.0.1:${WEB_PORT}` : 'http://127.0.0.1:18080';
  app = await buildServer({
    db, engine, game, market, vault: chain.vault,
    config: {
      sessionSecret: 's'.repeat(48), siteDomain: new URL(origin).host, webOrigin: origin,
      chainId: chain.chainId, feeBps: 50n, secureCookies: false,
    },
  });
  const listening = await app.listen({ host: '127.0.0.1', port: apiPort });
  base = WEB_PORT ? origin : listening;
}, 60_000);

afterAll(async () => {
  await app?.close();
  chain?.stop();
});

describe('a trade from deposit to payout', () => {
  it('lets one wallet deposit and list Stardust and another buy it with USDC', async () => {
    const seller = session();
    const buyer = session();
    await signIn(seller, chain.seller);
    await signIn(buyer, chain.buyer);

    // Seller deposits 5 Stardust: asks for an amount, sends exactly the tagged amount in the game.
    const intent = await seller('POST', '/deposits', { msd: '5000' });
    expect(intent.hubAddress.toLowerCase()).toBe(game.address);
    game.receive(BigInt(intent.tagMsd), new Date());
    expect(await pollDeposits(db, game, new Date())).toEqual({ credited: 1, quarantined: 0 });
    expect((await seller('GET', '/me')).stardust.free).toBe(intent.tagMsd);

    // Seller lists 4 Stardust at 2.5 USDC each; it shows in the public book.
    const priceMicro = 2_500_000n;
    await seller('POST', '/orders', { side: 'ask', msd: '4000', priceMicro: `${priceMicro}`, ioc: false });
    expect((await buyer('GET', '/market')).asks).toEqual([[`${priceMicro}`, '4000']]);

    // Buyer funds the vault with exactly what the order needs, as the web app does.
    const msd = 4000n;
    const need = costMicro(msd, priceMicro) + 1_000n;
    const market = await buyer('GET', '/market');
    expect(market.vaultAddress.toLowerCase()).toBe(chain.vaultAddress.toLowerCase());
    const send = async (address: `0x${string}`, abi: any, functionName: string, args: unknown[]) => {
      const hash = await chain.wallet(chain.buyer).writeContract({ address, abi, functionName, args, account: chain.buyer, chain: foundry });
      await chain.publicClient.waitForTransactionReceipt({ hash });
    };
    const mint = await chain.wallet(chain.owner).writeContract({
      address: chain.usdc, abi: mockUsdcAbi, functionName: 'mint', args: [chain.buyer.address, need], account: chain.owner, chain: foundry,
    });
    await chain.publicClient.waitForTransactionReceipt({ hash: mint });
    await send(chain.usdc, mockUsdcAbi, 'approve', [chain.vaultAddress, need]);
    await send(chain.vaultAddress, vaultAbi, 'deposit', [need]);
    await chain.vault.syncEvents(db, noop);
    expect((await buyer('GET', '/me')).usdc.vault).toBe(`${need}`);

    // Buyer signs a bid and takes the listing.
    const bid: Bid = { buyer: chain.buyer.address, maxMsd: msd, priceMicro, expiry: (await chain.chainNow()) + 1800n, nonce: 7n };
    const sig = await chain.signBid(chain.buyer, bid);
    const placed = await buyer('POST', '/orders', {
      side: 'bid', sig, ioc: true,
      bid: { buyer: bid.buyer, maxMsd: `${bid.maxMsd}`, priceMicro: `${bid.priceMicro}`, expiry: `${bid.expiry}`, nonce: `${bid.nonce}` },
    });
    expect(placed.fills).toEqual([{ msd: '4000', priceMicro: `${priceMicro}` }]);

    // Settlement pays the seller's wallet directly, less the 0.5% fee.
    const sellerBefore = await chain.usdcBalance(chain.seller.address);
    expect(await settlePending(db, chain.vault, new Date(), { stardustFeeBps: 50n })).toMatchObject({ settled: 1, reversed: 0 });
    expect((await chain.usdcBalance(chain.seller.address)) - sellerBefore).toBe(9_950_000n);
    expect(await chain.vault.balanceOf(chain.buyer.address)).toBe(1_000n);

    // The buyer's Stardust, less the 0.5% fee, is sent to them in the game automatically.
    await processNextSend(db, game, new Date());
    expect(game.sendCalls).toEqual([expect.objectContaining({ recipient: chain.buyer.address.toLowerCase(), msd: 3980n })]);

    // What is left: the seller's unsold Stardust, and our fee. The hub holds exactly that.
    const sellerMe = await seller('GET', '/me');
    expect(BigInt(sellerMe.stardust.free)).toBe(BigInt(intent.tagMsd) - 4000n);
    expect((await buyer('GET', '/fills')).fills).toHaveLength(1);
    expect(await ledgerTotal(db)).toBe(game.normalMsd);
    expect(game.normalMsd).toBe(BigInt(intent.tagMsd) - 3980n);
  }, 60_000);
});
