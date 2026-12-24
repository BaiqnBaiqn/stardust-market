/**
 * Owner command line. It runs as its own process, separate from the server, so it acts only
 * through the database (and, for one command, the chain). The server picks changes up on its
 * next loop.
 *
 *   pnpm --filter @sm/server admin <command>
 *
 * Needs DATABASE_URL. `usdc resync` also needs BASE_RPC_URL, VAULT_ADDRESS, CHAIN_ID and
 * OPERATOR_PRIVATE_KEY, and uses LOG_CHUNK_BLOCKS if set. `resume --accept-config` reads the game's public state.
 */
import { formatStardust, formatUsdc } from '@sm/core';
import { Vault } from './chain/vault';
import { createDb, type Db } from './db/client';
import { GameClient } from './game/client';
import { clearHalt, halt, haltState } from './halts';
import { resolveQuarantine } from './hub/deposits';
import { enqueueFeeSweep, resolveStuckSend } from './hub/sender';
import { ledgerTotal } from './ledger';
import { forceWindDown, unreturned } from './winddown';
import { safeError } from './log';
import { requireAddress } from './address';

const USAGE = `Commands:
  status                                  halt state, balances, queues
  halt <reason...>                        stop matching (withdrawals keep working)
  resume [--accept-config]                clear the halt; --accept-config also accepts the game's new config version
  quarantine list                         receipts that matched no deposit
  quarantine resolve <entryId> <address>  credit a quarantined receipt to a user
  send list                               sends that are stuck or were refused
  send resolve <sendId> sent [entryId]    settle a stuck send that hub history shows went out; give the
                                          history entry's id when you have it, so the send is tied to it
  send resolve <sendId> not-sent          settle a stuck send that hub history shows did not go out; the
                                          balance goes back to the user
  sweep-fees <ownerGameAddress>           queue the Stardust fee balance to the owner now
  unreturned                              balances still on the venue
  winddown --now                          close trading and return every balance on the next check
  usdc resync <address>                   reset a frozen account's USDC mirror from the chain and unfreeze it`;

function need(value: string | undefined, name: string): string {
  if (!value) throw new Error(`${name} is required.\n\n${USAGE}`);
  return value;
}

async function status(db: Db): Promise<void> {
  const h = await haltState(db);
  const [closed, total, fee, quarantine, sends, fills, usdc, frozen] = await Promise.all([
    db.query(`select 1 from kv where key = 'market_closed'`),
    db.tx((tx) => ledgerTotal(tx)),
    db.query<{ msd: string }>(`select msd from system_balances where key = 'fee'`),
    db.query<{ msd: string }>(`select msd from system_balances where key = 'quarantine'`),
    db.query<{ status: string; n: string }>(`select status, count(*) as n from sends group by status`),
    db.query<{ status: string; n: string }>(`select status, count(*) as n from fills group by status`),
    db.query<{ vault: string; hold: string }>(`select coalesce(sum(vault_micro), 0) as vault, coalesce(sum(hold_micro), 0) as hold from usdc_accounts`),
    db.query<{ address: string }>(`select address from usdc_accounts where frozen`),
  ]);
  console.log(`trading:      ${closed.length ? 'CLOSED (wind-down)' : h.halted ? `HALTED since ${h.since?.toISOString()}: ${h.reason}` : 'open'}`);
  console.log(`hub should hold: ${formatStardust(total)} Stardust (fees ${formatStardust(BigInt(fee[0]?.msd ?? 0))}, quarantine ${formatStardust(BigInt(quarantine[0]?.msd ?? 0))})`);
  console.log(`usdc mirrored: ${formatUsdc(BigInt(usdc[0]!.vault))} in vault, ${formatUsdc(BigInt(usdc[0]!.hold))} held`);
  console.log(`sends:        ${sends.map((r) => `${r.status} ${r.n}`).join(', ') || 'none'}`);
  console.log(`fills:        ${fills.map((r) => `${r.status} ${r.n}`).join(', ') || 'none'}`);
  if (frozen.length) console.log(`frozen usdc accounts: ${frozen.map((r) => r.address).join(', ')}`);
}

async function main(argv: string[]): Promise<void> {
  const [command, ...args] = argv;
  if (!command || command === 'help' || command === '--help') {
    console.log(USAGE);
    return;
  }
  const db = await createDb(need(process.env.DATABASE_URL, 'DATABASE_URL'));
  try {
    switch (command) {
      case 'status':
        await status(db);
        break;
      case 'halt':
        await halt(db, `Owner: ${need(args.join(' '), 'A reason')}`);
        console.log('Trading halted.');
        break;
      case 'resume': {
        if (args.includes('--accept-config')) {
          const game = new GameClient({
            baseUrl: process.env.GAME_BASE_URL ?? 'https://play.onchainheroes.xyz/api',
            privateKey: `0x${'01'.repeat(32)}`, // state() is public; no sign-in happens
          });
          const state = await game.state();
          await db.query(
            `insert into kv (key, value) values ('game_config_version', $1::jsonb) on conflict (key) do update set value = $1::jsonb`,
            [JSON.stringify(state.configVersion)],
          );
          console.log(`Accepted game config ${state.configVersion}.`);
        }
        await clearHalt(db);
        console.log('Halt cleared. If the cause is still present the server will halt again.');
        break;
      }
      case 'quarantine':
        if (args[0] === 'list') {
          const rows = await db.query<{ entry_id: string; msd: string; at: Date; resolved_to: string | null }>(
            `select entry_id, msd, at, resolved_to from quarantine order by at`,
          );
          for (const r of rows) {
            console.log(`${r.entry_id}  ${formatStardust(BigInt(r.msd)).padStart(14)} Stardust  ${r.at.toISOString()}  ${r.resolved_to ? `-> ${r.resolved_to}` : 'UNRESOLVED'}`);
          }
          if (!rows.length) console.log('Nothing quarantined.');
        } else if (args[0] === 'resolve') {
          const entryId = need(args[1], 'entryId');
          const address = requireAddress(args[2], 'address');
          await resolveQuarantine(db, entryId, address);
          console.log(`Credited ${entryId} to ${address}.`);
        } else throw new Error(USAGE);
        break;
      case 'send':
        if (args[0] === 'list') {
          const rows = await db.query<{ id: string; address: string; msd: string; kind: string; status: string; error: string | null; last_attempt_at: Date | null }>(
            `select id, address, msd, kind, status, error, last_attempt_at from sends where status in ('stuck', 'refused') order by seq`,
          );
          for (const r of rows) {
            console.log(`${r.id}  ${r.status.padEnd(7)} ${r.kind.padEnd(8)} ${formatStardust(BigInt(r.msd)).padStart(14)}  ${r.address}  ${r.last_attempt_at?.toISOString() ?? ''}  ${r.error ?? ''}`);
          }
          if (!rows.length) console.log('No stuck or refused sends.');
        } else if (args[0] === 'resolve') {
          const id = need(args[1], 'sendId');
          const outcome = need(args[2], 'outcome');
          await resolveStuckSend(db, id, outcome, args[3]);
          console.log(
            `Send ${id} resolved as ${outcome}.${outcome === 'not-sent' ? ' The balance is back with the user; they can withdraw again.' : args[3] ? ` Tied to history entry ${args[3]}.` : ''}`,
          );
        } else throw new Error(USAGE);
        break;
      case 'sweep-fees': {
        const id = await enqueueFeeSweep(db, requireAddress(args[0], 'ownerGameAddress'));
        console.log(id ? `Fee sweep queued (${id}).` : 'Nothing to sweep, or a sweep is already queued.');
        break;
      }
      case 'unreturned': {
        const rows = await unreturned(db);
        for (const r of rows) console.log(`${r.address}  ${formatStardust(r.msd).padStart(14)} Stardust  ${r.error ?? ''}`);
        if (!rows.length) console.log('Every balance has been returned.');
        break;
      }
      case 'winddown':
        if (!args.includes('--now')) throw new Error('This closes trading for good. Run it as: winddown --now');
        await forceWindDown(db);
        console.log('Wind-down will start on the server\'s next check (within 30 seconds).');
        break;
      case 'usdc':
        if (args[0] !== 'resync') throw new Error(USAGE);
        {
          const address = requireAddress(args[1], 'address');
          const logChunk = process.env.LOG_CHUNK_BLOCKS ? Number(process.env.LOG_CHUNK_BLOCKS) : undefined;
          if (logChunk !== undefined && !(Number.isInteger(logChunk) && logChunk >= 1)) throw new Error('LOG_CHUNK_BLOCKS must be a whole number of at least 1');
          const vault = new Vault({
            rpcUrl: need(process.env.BASE_RPC_URL, 'BASE_RPC_URL'),
            address: need(process.env.VAULT_ADDRESS, 'VAULT_ADDRESS') as `0x${string}`,
            operatorKey: need(process.env.OPERATOR_PRIVATE_KEY, 'OPERATOR_PRIVATE_KEY') as `0x${string}`,
            chainId: Number(process.env.CHAIN_ID ?? 8453),
            logChunk,
          });
          const balance = await vault.resyncUser(db, address);
          console.log(`${address} resynced to ${formatUsdc(balance)} USDC and unfrozen.`);
        }
        break;
      default:
        throw new Error(`Unknown command "${command}".\n\n${USAGE}`);
    }
  } finally {
    await db.close();
  }
}

main(process.argv.slice(2)).catch((err) => {
  console.error(safeError(err));
  process.exit(1);
});
