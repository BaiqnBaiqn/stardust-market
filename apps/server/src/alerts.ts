/**
 * Alerts to the operator: a short message posted to a webhook when something needs a person.
 *
 * Sending one must never get in the way of what caused it. `send` returns at once; the request
 * runs on its own with a short timeout, and a failure is only logged. The webhook address is a
 * secret (anyone who has it can post to the channel) and is never logged: errors go through
 * `safeError`, which cuts every address down to its host.
 *
 * Alerts go to the operator only, so they may carry what public responses must not, such as the
 * reason for a halt.
 */
import { formatEther } from 'viem';
import type { Db } from './db/client';
import { safeError } from './log';
import { unreturned, type WindDownStatus } from './winddown';

export interface Alerter {
  /** Queues `text` to be posted. Never throws and never waits. */
  send(text: string): void;
}

const DEFAULT_TIMEOUT_MS = 5_000;
const PREFIX = 'Stardust Market: ';

export function createAlerter(opts: { url: string | undefined; fetch?: typeof fetch; timeoutMs?: number }): Alerter {
  const { url } = opts;
  if (!url) return { send() {} };
  const post = opts.fetch ?? fetch;
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  return {
    send(text) {
      const message = PREFIX + text;
      // Slack reads `text`, Discord reads `content`; each ignores the other.
      const body = JSON.stringify({ text: message, content: message });
      void (async () => {
        const res = await post(url, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body,
          signal: AbortSignal.timeout(timeoutMs),
        });
        if (!res.ok) throw new Error(`the webhook answered ${res.status}`);
      })().catch((err) => console.error('[alert] could not send an alert:', safeError(err)));
    },
  };
}

/**
 * Turns a run of failures in a background loop into an alert. One failure is ordinary (a node
 * hiccup, a rate limit), so nothing is sent until a loop has failed several times in a row, and
 * then at most once in a while for as long as it keeps failing.
 */
export class LoopWatch {
  private readonly loops = new Map<string, { failures: number; alertedAt: number | null }>();

  constructor(
    private readonly alerter: Alerter,
    private readonly threshold = 5,
    private readonly repeatMs = 10 * 60_000,
  ) {}

  ok(name: string): void {
    this.loops.delete(name);
  }

  failed(name: string, err: unknown, nowMs = Date.now()): void {
    const state = this.loops.get(name) ?? { failures: 0, alertedAt: null };
    state.failures++;
    this.loops.set(name, state);
    if (state.failures < this.threshold) return;
    if (state.alertedAt !== null && nowMs - state.alertedAt < this.repeatMs) return;
    state.alertedAt = nowMs;
    this.alerter.send(`the "${name}" loop has failed ${state.failures} times in a row. Latest error: ${safeError(err).slice(0, 300)}`);
  }
}

/**
 * Alerts when the operator wallet is running out of ETH. It pays the gas for every settlement:
 * with none left, no trade settles and every fill is reversed at its deadline.
 */
export class LowBalanceWatch {
  private alertedAt: number | null = null;

  constructor(
    private readonly alerter: Alerter,
    private readonly minWei: bigint,
    private readonly operator: string,
    private readonly repeatMs = 60 * 60_000,
  ) {}

  check(balanceWei: bigint, nowMs = Date.now()): void {
    if (balanceWei >= this.minWei) {
      if (this.alertedAt !== null) this.alerter.send(`the operator wallet is back above ${formatEther(this.minWei)} ETH (${formatEther(balanceWei)} ETH).`);
      this.alertedAt = null;
      return;
    }
    if (this.alertedAt !== null && nowMs - this.alertedAt < this.repeatMs) return;
    this.alertedAt = nowMs;
    this.alerter.send(
      `the operator wallet ${this.operator} holds ${formatEther(balanceWei)} ETH, below ${formatEther(this.minWei)}. It pays the gas for settlements: top it up on Base.`,
    );
  }
}

/**
 * Says when the wind-down starts and when it finishes, once each. What has been said is kept in
 * the database, so a restart in the middle does not say it again. Call it with the result of
 * every wind-down check.
 */
export function windDownAnnouncer(db: Db, alerter: Alerter): (status: WindDownStatus) => Promise<void> {
  const KEY = 'winddown_announced';
  const rank = { open: 0, closing: 1, closed: 2 } as const;
  return async (status) => {
    if (status === 'open') return;
    const stored = await db.query<{ value: WindDownStatus }>(`select value from kv where key = $1`, [KEY]);
    const said = stored[0]?.value ?? 'open';
    if (rank[status] <= rank[said]) return;
    await db.query(`insert into kv (key, value) values ($1, $2::jsonb) on conflict (key) do update set value = $2::jsonb`, [KEY, JSON.stringify(status)]);
    if (said === 'open') alerter.send('the wind-down has started. Trading is closed, open orders are cancelled and balances are being returned.');
    if (status !== 'closed') return;
    const left = (await unreturned(db)).length;
    alerter.send(
      left === 0
        ? 'the wind-down has finished. Every balance has been returned.'
        : `the wind-down has finished with ${left} balance${left === 1 ? '' : 's'} still on the venue. See "admin unreturned".`,
    );
  };
}
