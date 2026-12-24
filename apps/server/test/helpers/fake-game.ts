import {
  GameRefused,
  type GameApi,
  type GameState,
  type HistoryEntry,
  type HistoryPage,
  type Lookup,
} from '../../src/game/client';

/**
 * An in-memory stand-in for the hub's game account. Receipts and sends append to its history,
 * which pages newest-first like the real API.
 */
export class FakeGame implements GameApi {
  readonly address = '0x00000000000000000000000000000000000000aa' as const;
  entries: HistoryEntry[] = [];
  normalMsd = 0n;
  reconciled = true;
  pageSize = 2;
  refusedRecipients = new Map<string, string>();
  sendCalls: { recipient: string; msd: bigint; requestId: string }[] = [];
  /**
   * Request ids the game has already carried out. The live game (checked 2026-12-22) answers a
   * repeat with success and does not send again. `refuseRepeats` makes it refuse instead, with
   * the error code its API also defines, so that path stays covered.
   */
  usedRequestIds = new Set<string>();
  refuseRepeats = false;
  /** Queue of errors to throw from send(); `{ error, applied }` also performs the send first. */
  sendFailures: (Error | { error: Error; applied: boolean })[] = [];
  gameState: GameState = {
    phase: 'OPEN',
    finalAt: new Date('2026-12-27T16:00:00.000Z'),
    closesAt: new Date('2026-12-28T16:00:00.000Z'),
    configVersion: 'ctc-2026-v9',
    converterMsdPerCapsule: 3_517_517n,
  };
  private n = 0;

  /** Simulates a player sending Stardust to the hub. */
  receive(msd: bigint, at: Date): string {
    return this.push('SEND_RECEIVE', msd, at);
  }

  private push(kind: string, delta: bigint, at: Date): string {
    const id = `entry-${String(++this.n).padStart(4, '0')}`;
    this.entries.unshift({ id, kind, at, normalDelta: delta, gasDelta: 0n });
    this.normalMsd += delta;
    return id;
  }

  async state(): Promise<GameState> {
    return this.gameState;
  }

  async position() {
    return { normalMsd: this.normalMsd, gasMsd: 0n };
  }

  async history(before?: string): Promise<HistoryPage> {
    const start = before ? this.entries.findIndex((e) => e.id === before) + 1 : 0;
    const entries = this.entries.slice(start, start + this.pageSize);
    const more = start + this.pageSize < this.entries.length;
    return {
      entries,
      nextCursor: more ? entries[entries.length - 1]!.id : null,
      normalMsd: this.normalMsd,
      ledgerMsd: this.normalMsd,
      reconciled: this.reconciled,
    };
  }

  async lookup(address: string): Promise<Lookup> {
    const refusal = this.refusedRecipients.get(address.toLowerCase());
    return refusal ? { ok: false, code: 'FORBIDDEN', message: refusal } : { ok: true, label: `player-${address.slice(2, 6)}` };
  }

  async send(recipient: string, msd: bigint, requestId: string) {
    this.sendCalls.push({ recipient, msd, requestId });
    const failure = this.sendFailures.shift();
    if (failure instanceof Error) throw failure;
    if (this.usedRequestIds.has(requestId)) {
      if (this.refuseRepeats) throw new GameRefused('CHASM_REQUEST_ID_USED', 'This request was already used', 409);
      return { normalMsd: this.normalMsd };
    }
    const refusal = this.refusedRecipients.get(recipient.toLowerCase());
    if (refusal) throw new GameRefused('FORBIDDEN', refusal, 403);
    if (msd > this.normalMsd) throw new GameRefused('BAD_REQUEST', 'Not enough Stardust', 400);
    this.push('send', -msd, this.now());
    this.usedRequestIds.add(requestId);
    if (failure) throw failure.error;
    return { normalMsd: this.normalMsd };
  }

  /** Clock used to stamp the hub's own sends; tests may override. */
  now: () => Date = () => new Date();
}
