/**
 * Measures how fast the game lets one account send Stardust, by passing 1 msd back and forth
 * between two accounts we control at an increasing rate until the first rate-limit response.
 * It also checks whether the game deduplicates a repeated requestId.
 *
 * It moves real Stardust, but only between the two accounts given, and the total held by the
 * pair never changes. One of them needs at least 0.01 Stardust.
 *
 *   PROBE_KEY_A=0x... PROBE_KEY_B=0x... pnpm --filter @sm/server exec tsx src/scripts/probe-send-rate.ts
 *
 * Record the output in docs/ops/send-rate.md and size WINDDOWN_LEAD_HOURS from it.
 */
import { GameClient, GameRateLimited, GameRefused } from '../game/client';

const baseUrl = process.env.GAME_BASE_URL ?? 'https://play.onchainheroes.xyz/api';
const keyA = process.env.PROBE_KEY_A as `0x${string}` | undefined;
const keyB = process.env.PROBE_KEY_B as `0x${string}` | undefined;
if (!keyA || !keyB) throw new Error('Set PROBE_KEY_A and PROBE_KEY_B');
const maxSends = Number(process.env.PROBE_MAX_SENDS ?? 120);

const a = new GameClient({ baseUrl, privateKey: keyA });
const b = new GameClient({ baseUrl, privateKey: keyB });
await Promise.all([a.login(), b.login()]);

const [posA, posB] = await Promise.all([a.position(), b.position()]);
console.log(`A ${a.address} holds ${posA.normalMsd} msd; B ${b.address} holds ${posB.normalMsd} msd`);
let [from, to] = posA.normalMsd >= posB.normalMsd ? [a, b] : [b, a];
if ((await from.position()).normalMsd < 10n) throw new Error('Neither account holds 10 msd to probe with');

// 1. Does a repeated requestId send twice?
const dupId = crypto.randomUUID();
const before = (await from.position()).normalMsd;
await from.send(to.address, 1n, dupId);
let dedup = 'unknown';
try {
  await from.send(to.address, 1n, dupId);
  const after = (await from.position()).normalMsd;
  dedup = before - after === 1n ? 'yes: second call did not send again' : 'NO: the same requestId sent twice';
} catch (err) {
  dedup = err instanceof GameRefused ? `second call refused with code ${err.code}: ${err.message}` : `second call failed (${err instanceof Error ? err.message : err})`;
  const after = (await from.position()).normalMsd;
  dedup += before - after === 1n ? '; sent once' : `; balance moved by ${before - after} msd`;
}
console.log(`requestId deduplicated: ${dedup}`);

// 2. Ramp the rate until the game pushes back.
let sent = 0;
let delayMs = 2000;
const started = Date.now();
let limit: { afterSends: number; delayMs: number; retryAfterMs: number } | null = null;
while (sent < maxSends) {
  try {
    await from.send(to.address, 1n, crypto.randomUUID());
    sent++;
    [from, to] = [to, from];
    if (sent % 10 === 0) {
      delayMs = Math.max(100, Math.floor(delayMs * 0.7));
      console.log(`${sent} sends ok; interval now ${delayMs} ms`);
    }
    await new Promise((r) => setTimeout(r, delayMs));
  } catch (err) {
    if (err instanceof GameRateLimited) {
      limit = { afterSends: sent, delayMs, retryAfterMs: err.retryAfterMs };
      break;
    }
    throw err;
  }
}

const minutes = (Date.now() - started) / 60_000;
console.log(JSON.stringify({ sent, minutes: Number(minutes.toFixed(2)), perMinute: Number((sent / minutes).toFixed(1)), limit }, null, 2));
console.log(limit ? 'Rate limit reached; see `limit` above.' : `No rate limit seen in ${sent} sends down to a ${delayMs} ms interval.`);
