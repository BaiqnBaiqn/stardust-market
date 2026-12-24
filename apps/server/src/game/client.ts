/**
 * Client for the Onchain Heroes private HTTP API, as observed on 2026-12-19.
 *
 * This API is undocumented and can change without notice. Every response is validated, and the
 * error classes below tell callers exactly what is known about the outcome:
 *
 *   GameRefused      the game said no; nothing happened
 *   GameRateLimited  nothing happened; retry after the given delay
 *   GameUnavailable  outcome unknown (network error, timeout, 5xx)
 *   GameSchemaError  the game answered in a shape we do not understand
 */
import { z } from 'zod';
import { privateKeyToAccount, type PrivateKeyAccount } from 'viem/accounts';

const SIWE_DOMAIN = 'play.onchainheroes.xyz';
const SIWE_URI = 'https://play.onchainheroes.xyz';
const SIWE_CHAIN_ID = 1;
const TIMEOUT_MS = 15_000;

export interface GameState {
  phase: string;
  finalAt: Date;
  closesAt: Date;
  configVersion: string;
  /** The game's running estimate of Stardust (in msd) per Heroic Capsule. Not a USDC price. */
  converterMsdPerCapsule: bigint;
}

export interface HistoryEntry {
  id: string;
  kind: string;
  at: Date;
  normalDelta: bigint;
  gasDelta: bigint;
}

export interface HistoryPage {
  entries: HistoryEntry[];
  nextCursor: string | null;
  normalMsd: bigint;
  ledgerMsd: bigint;
  reconciled: boolean;
}

export type Lookup = { ok: true; label: string } | { ok: false; code: string; message: string };

export class GameRateLimited extends Error {
  constructor(public readonly retryAfterMs: number) {
    super(`Game rate limit; retry after ${retryAfterMs} ms`);
    this.name = 'GameRateLimited';
  }
}

export class GameRefused extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly status: number,
  ) {
    super(message);
    this.name = 'GameRefused';
  }
}

export class GameSchemaError extends Error {
  constructor(what: string, detail: string) {
    super(`Unexpected game response for ${what}: ${detail}`);
    this.name = 'GameSchemaError';
  }
}

export class GameUnavailable extends Error {
  constructor(detail: string) {
    super(`Game unavailable: ${detail}`);
    this.name = 'GameUnavailable';
  }
}

const msd = z
  .string()
  .regex(/^-?\d+$/)
  .transform((s) => BigInt(s));
const isoDate = z
  .string()
  .datetime()
  .transform((s) => new Date(s));

const stateSchema = z.object({
  phase: z.string(),
  finalAt: isoDate,
  closesAt: isoDate,
  configVersion: z.string(),
  pricePerSpot: z.object({ starbornMsd: msd }),
});

const positionSchema = z.object({
  normalMsd: msd,
  gasMsd: msd,
  blockers: z.array(z.object({ code: z.string() })).default([]),
});

const historySchema = z.object({
  entries: z.array(z.object({ id: z.string(), kind: z.string(), at: isoDate, normalDelta: msd, gasDelta: msd })),
  nextCursor: z.string().nullable(),
  normalMsd: msd,
  ledgerMsd: msd,
  reconciled: z.boolean(),
});

const actionSchema = z.object({ actionId: z.string(), action: z.string(), normalMsd: msd, gasMsd: msd });
const recipientSchema = z.object({ label: z.string() });
const sessionMeSchema = z.object({ user: z.object({ username: z.string().nullable() }) });
const errorSchema = z.object({
  error: z.object({
    code: z.string().default('UNKNOWN'),
    message: z.string().default('Request refused'),
    details: z.object({ retryAfterMs: z.number().optional() }).passthrough().optional(),
  }),
});

interface RequestOpts {
  method?: 'GET' | 'POST';
  body?: unknown;
  headers?: Record<string, string>;
  /** Public endpoints skip sign-in. */
  auth?: boolean;
}

export class GameClient {
  readonly address: `0x${string}`;
  private readonly account: PrivateKeyAccount;
  private readonly baseUrl: string;
  private readonly fetchImpl: typeof fetch;
  private readonly cookies = new Map<string, string>();
  private signedIn = false;
  private loggingIn: Promise<void> | null = null;

  constructor(opts: { baseUrl: string; privateKey: `0x${string}`; fetch?: typeof fetch }) {
    this.account = privateKeyToAccount(opts.privateKey);
    this.address = this.account.address;
    this.baseUrl = opts.baseUrl.replace(/\/$/, '');
    this.fetchImpl = opts.fetch ?? fetch;
  }

  /** Signs in with the hub wallet. Concurrent callers share one attempt. */
  login(): Promise<void> {
    this.loggingIn ??= this.doLogin().finally(() => {
      this.loggingIn = null;
    });
    return this.loggingIn;
  }

  private async doLogin(): Promise<void> {
    this.signedIn = false;
    this.cookies.clear();
    const nonceRes = await this.raw('/auth/session/nonce', {});
    const nonce = (await nonceRes.text()).trim();
    if (!nonceRes.ok || !/^[A-Za-z0-9]{8,}$/.test(nonce)) {
      throw new GameUnavailable(`could not get a sign-in nonce (HTTP ${nonceRes.status})`);
    }
    // EIP-4361 with no statement: two blank lines follow the address.
    const message = [
      `${SIWE_DOMAIN} wants you to sign in with your Ethereum account:`,
      this.address,
      '',
      '',
      `URI: ${SIWE_URI}`,
      'Version: 1',
      `Chain ID: ${SIWE_CHAIN_ID}`,
      `Nonce: ${nonce}`,
      `Issued At: ${new Date().toISOString()}`,
    ].join('\n');
    const signature = await this.account.signMessage({ message });
    const verify = await this.raw('/auth/session/verify', { method: 'POST', body: { message, signature } });
    if (!verify.ok) throw new GameUnavailable(`sign-in was rejected (HTTP ${verify.status})`);
    this.signedIn = true;
  }

  /** Makes a fresh wallet usable in the event: a username, then the wallet confirmation. */
  async ensureRegistered(username: string): Promise<void> {
    const me = await this.request('session-me', '/auth/session/session-me', sessionMeSchema);
    if (me.user.username === null) {
      await this.request('username', '/user/profile/username', z.object({}).passthrough(), {
        method: 'POST',
        body: { username },
      });
    }
    const position = await this.request('position', '/chasm/position', positionSchema);
    if (position.blockers.some((b) => b.code === 'CONFIRM_ADDRESS')) {
      await this.action({ action: 'confirm-address' }, crypto.randomUUID());
    }
  }

  async state(): Promise<GameState> {
    const s = await this.request('state', '/chasm/state', stateSchema, { auth: false });
    return {
      phase: s.phase,
      finalAt: s.finalAt,
      closesAt: s.closesAt,
      configVersion: s.configVersion,
      converterMsdPerCapsule: s.pricePerSpot.starbornMsd,
    };
  }

  async position(): Promise<{ normalMsd: bigint; gasMsd: bigint }> {
    const p = await this.request('position', '/chasm/position', positionSchema);
    return { normalMsd: p.normalMsd, gasMsd: p.gasMsd };
  }

  /** The hub's own ledger, newest first. */
  async history(before?: string): Promise<HistoryPage> {
    const cursor = before ? `&before=${encodeURIComponent(before)}` : '';
    return this.request('history', `/chasm/position?history=1${cursor}`, historySchema);
  }

  /** Whether `address` is a player who can receive Stardust. A refusal is a normal answer. */
  async lookup(address: string): Promise<Lookup> {
    try {
      const r = await this.request('recipient', `/chasm/recipient?address=${encodeURIComponent(address)}`, recipientSchema);
      return { ok: true, label: r.label };
    } catch (err) {
      if (err instanceof GameRefused) return { ok: false, code: err.code, message: err.message };
      throw err;
    }
  }

  /** Irreversibly sends Stardust from the hub. `requestId` must be stable across retries. */
  async send(recipient: string, amountMsd: bigint, requestId: string): Promise<{ normalMsd: bigint }> {
    const r = await this.action({ action: 'send', recipient, amountMsd: amountMsd.toString() }, requestId);
    return { normalMsd: r.normalMsd };
  }

  private action(params: Record<string, unknown>, requestId: string) {
    return this.request('action', '/chasm/actions', actionSchema, {
      method: 'POST',
      body: { ...params, requestId, confirmedAddress: this.address },
      headers: { 'x-chasm-request-id': requestId, 'x-chasm-confirmed-address': this.address },
    });
  }

  private async request<S extends z.ZodTypeAny>(what: string, path: string, schema: S, opts: RequestOpts = {}): Promise<z.output<S>> {
    const needsAuth = opts.auth !== false;
    if (needsAuth && !this.signedIn) await this.login();

    let res = await this.raw(path, opts);
    if (res.status === 401 && needsAuth) {
      // A 401 means the request was not processed, so one fresh sign-in and retry is safe.
      await this.login();
      res = await this.raw(path, opts);
      if (res.status === 401) throw new GameUnavailable(`still unauthorised for ${what} after signing in again`);
    }

    const text = await res.text();
    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch {
      json = undefined;
    }

    if (res.ok) {
      const parsed = schema.safeParse(json);
      if (!parsed.success) throw new GameSchemaError(what, parsed.error.issues[0]?.message ?? 'not JSON');
      return parsed.data;
    }
    if (res.status >= 500) throw new GameUnavailable(`HTTP ${res.status} for ${what}`);

    const err = errorSchema.safeParse(json);
    if (res.status === 429) {
      throw new GameRateLimited((err.success && err.data.error.details?.retryAfterMs) || 1000);
    }
    // Only the game's own error body proves the game refused the request. A 4xx in any other
    // shape came from something in between, and the request may still have gone through.
    if (!err.success) throw new GameUnavailable(`HTTP ${res.status} for ${what}, not in the game's error format`);
    throw new GameRefused(err.data.error.code, err.data.error.message, res.status);
  }

  private async raw(path: string, opts: RequestOpts): Promise<Response> {
    const headers: Record<string, string> = { accept: 'application/json, text/plain, */*', ...opts.headers };
    if (opts.body !== undefined) headers['content-type'] = 'application/json';
    if (this.cookies.size > 0) {
      headers.cookie = [...this.cookies].map(([k, v]) => `${k}=${v}`).join('; ');
    }
    let res: Response;
    try {
      res = await this.fetchImpl(`${this.baseUrl}${path}`, {
        method: opts.method ?? 'GET',
        headers,
        body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch (err) {
      throw new GameUnavailable(err instanceof Error ? err.message : String(err));
    }
    for (const cookie of res.headers.getSetCookie()) {
      const pair = cookie.split(';')[0] ?? '';
      const eq = pair.indexOf('=');
      if (eq > 0) this.cookies.set(pair.slice(0, eq).trim(), pair.slice(eq + 1).trim());
    }
    return res;
  }
}

/** The part of the client the rest of the server depends on; tests substitute a fake. */
export type GameApi = Pick<GameClient, 'address' | 'state' | 'position' | 'history' | 'lookup' | 'send'>;
