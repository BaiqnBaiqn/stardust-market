/**
 * Read-only check of the game API. Signs in with HUB_PRIVATE_KEY and prints the event state,
 * the account's position and its latest history. It never sends anything.
 *
 *   HUB_PRIVATE_KEY=0x... pnpm --filter @sm/server exec tsx src/scripts/game-smoke.ts
 */
import { GameClient } from '../game/client';

const privateKey = process.env.HUB_PRIVATE_KEY as `0x${string}` | undefined;
if (!privateKey) throw new Error('Set HUB_PRIVATE_KEY');

const game = new GameClient({
  baseUrl: process.env.GAME_BASE_URL ?? 'https://play.onchainheroes.xyz/api',
  privateKey,
});
const show = (v: unknown) => JSON.stringify(v, (_, x) => (typeof x === 'bigint' ? x.toString() : x), 2);

console.log('account', game.address);
console.log('state', show(await game.state()));
await game.login();
console.log('position', show(await game.position()));
const page = await game.history();
console.log('history', show({ ...page, entries: page.entries.slice(0, 5) }));
