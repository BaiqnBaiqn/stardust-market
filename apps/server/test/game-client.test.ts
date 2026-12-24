import { describe, expect, it } from 'vitest';
import { privateKeyToAccount } from 'viem/accounts';
import { recoverMessageAddress } from 'viem';
import {
  GameClient,
  GameRateLimited,
  GameRefused,
  GameSchemaError,
  GameUnavailable,
} from '../src/game/client';
import { fakeFetch, fixture, loginHandlers, on } from './helpers/fake-fetch';

const KEY = `0x${'22'.repeat(32)}` as const;
const ADDRESS = privateKeyToAccount(KEY).address;
const BASE = 'https://game.test/api';

function client(...handlers: Parameters<typeof fakeFetch>) {
  const fake = fakeFetch(...handlers);
  return { game: new GameClient({ baseUrl: BASE, privateKey: KEY, fetch: fake.fetch }), calls: fake.calls };
}

describe('GameClient', () => {
  it('signs in with the exact message the game expects and carries the nonce cookie', async () => {
    const { game, calls } = client(...loginHandlers);
    await game.login();

    const verify = calls.find((c) => c.path === '/auth/session/verify')!;
    expect(verify.headers.cookie).toBe('siwe=nonce-cookie');
    const lines = (verify.body.message as string).split('\n');
    expect(lines.slice(0, 7)).toEqual([
      'play.onchainheroes.xyz wants you to sign in with your Ethereum account:',
      ADDRESS,
      '',
      '',
      'URI: https://play.onchainheroes.xyz',
      'Version: 1',
      'Chain ID: 1',
    ]);
    expect(lines[7]).toBe('Nonce: tEpEU8CF5sIc6jkSl');
    expect(lines[8]).toMatch(/^Issued At: \d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);
    expect(lines).toHaveLength(9);
    expect(await recoverMessageAddress({ message: verify.body.message, signature: verify.body.signature })).toBe(ADDRESS);
  });

  it('reads the public event state without signing in', async () => {
    const { game, calls } = client(on('GET', '/chasm/state', { json: fixture('state') }));
    const state = await game.state();
    expect(state.phase).toBe('OPEN');
    expect(state.finalAt.toISOString()).toBe('2026-12-27T16:00:00.000Z');
    expect(state.closesAt.toISOString()).toBe('2026-12-28T16:00:00.000Z');
    expect(state.configVersion).toBe('ctc-2026-v9');
    expect(state.converterMsdPerCapsule).toBeGreaterThan(0n);
    expect(calls).toHaveLength(1);
  });

  it('parses the position into bigints', async () => {
    const { game } = client(...loginHandlers, on('GET', '/chasm/position', { json: fixture('position') }));
    expect(await game.position()).toEqual({ normalMsd: 1000n, gasMsd: 0n });
  });

  it('parses history entries and passes the cursor', async () => {
    const { game, calls } = client(...loginHandlers, on('GET', /^\/chasm\/position\?history=1/, { json: fixture('history') }));
    const page = await game.history();
    expect(page.entries[0]).toEqual({
      id: 'cmxv2zl86001fl308hse6i3j7',
      kind: 'SEND_RECEIVE',
      at: new Date('2026-12-20T00:01:38.359Z'),
      normalDelta: 401n,
      gasDelta: 0n,
    });
    expect(page.entries[1]?.normalDelta).toBe(-1n);
    expect(page).toMatchObject({ nextCursor: null, normalMsd: 1000n, ledgerMsd: 1000n, reconciled: true });

    await game.history('abc/1');
    expect(calls.at(-1)!.path).toBe('/chasm/position?history=1&before=abc%2F1');
  });

  it('sends with the request id in the body and both headers', async () => {
    const { game, calls } = client(...loginHandlers, on('POST', '/chasm/actions', { json: fixture('send') }));
    const result = await game.send('0x4C9A2b62829CC70c43Bc0f471ACF96A6D1c995e5', 400n, 'req-1');
    expect(result).toEqual({ normalMsd: 600n });

    const call = calls.at(-1)!;
    expect(call.body).toEqual({
      action: 'send',
      recipient: '0x4C9A2b62829CC70c43Bc0f471ACF96A6D1c995e5',
      amountMsd: '400',
      requestId: 'req-1',
      confirmedAddress: ADDRESS,
    });
    expect(call.headers['x-chasm-request-id']).toBe('req-1');
    expect(call.headers['x-chasm-confirmed-address']).toBe(ADDRESS);
    expect(call.headers.cookie).toBe('siwe=session-cookie');
  });

  it('reports a rate limit with the delay the game asked for', async () => {
    const { game } = client(...loginHandlers, on('POST', '/chasm/actions', { status: 429, json: fixture('rate-limited') }));
    const err = await game.send('0xabc', 1n, 'r').catch((e) => e);
    expect(err).toBeInstanceOf(GameRateLimited);
    expect(err.retryAfterMs).toBe(1500);
  });

  it('returns a refused lookup as a value, and an accepted one with its label', async () => {
    const refused = client(...loginHandlers, on('GET', /^\/chasm\/recipient/, { status: 403, json: fixture('recipient-refused') }));
    expect(await refused.game.lookup('0xabc')).toEqual({
      ok: false,
      code: 'FORBIDDEN',
      message: 'Confirm an EOA wallet for your NFTs first',
    });
    const ok = client(...loginHandlers, on('GET', /^\/chasm\/recipient/, { json: fixture('recipient-ok') }));
    expect(await ok.game.lookup('0xabc')).toEqual({ ok: true, label: 'dustrunner7342' });
    expect(ok.calls.at(-1)!.path).toBe('/chasm/recipient?address=0xabc');
  });

  it('throws GameRefused when the game definitively rejects a send', async () => {
    const { game } = client(
      ...loginHandlers,
      on('POST', '/chasm/actions', { status: 400, json: { error: { code: 'BAD_REQUEST', message: 'Cannot send to yourself' } } }),
    );
    const err = await game.send('0xabc', 1n, 'r').catch((e) => e);
    expect(err).toBeInstanceOf(GameRefused);
    expect(err.code).toBe('BAD_REQUEST');
    expect(err.message).toContain('Cannot send to yourself');
  });

  it('treats a 4xx that is not the game\'s own error as an unknown outcome, not a refusal', async () => {
    // A proxy in front of the game can answer 408 or 409 for a request the game did process.
    const html = client(...loginHandlers, on('POST', '/chasm/actions', { status: 408, text: '<html>Request Timeout</html>' }));
    expect(await html.game.send('0xabc', 1n, 'r').catch((e) => e)).toBeInstanceOf(GameUnavailable);
    const odd = client(...loginHandlers, on('POST', '/chasm/actions', { status: 409, json: { message: 'conflict' } }));
    expect(await odd.game.send('0xabc', 1n, 'r').catch((e) => e)).toBeInstanceOf(GameUnavailable);
  });

  it('throws GameUnavailable when the outcome of a send is unknown', async () => {
    const network = client(...loginHandlers, on('POST', '/chasm/actions', new TypeError('fetch failed')));
    await expect(network.game.send('0xabc', 1n, 'r')).rejects.toBeInstanceOf(GameUnavailable);
    const gateway = client(...loginHandlers, on('POST', '/chasm/actions', { status: 502, text: 'Bad Gateway' }));
    await expect(gateway.game.send('0xabc', 1n, 'r')).rejects.toBeInstanceOf(GameUnavailable);
  });

  it('throws GameSchemaError when a success response has an unexpected shape', async () => {
    const { game } = client(...loginHandlers, on('POST', '/chasm/actions', { json: { actionId: 'x', action: 'send' } }));
    await expect(game.send('0xabc', 1n, 'r')).rejects.toBeInstanceOf(GameSchemaError);
    const html = client(...loginHandlers, on('GET', '/chasm/position', { text: '<!DOCTYPE html>' }));
    await expect(html.game.position()).rejects.toBeInstanceOf(GameSchemaError);
  });

  it('signs in again once when the session has expired, then retries', async () => {
    let positions = 0;
    const { game, calls } = client(
      ...loginHandlers,
      on('GET', '/chasm/position', () =>
        ++positions === 1
          ? { status: 401, json: { error: { code: 'UNAUTHORIZED', message: 'No user session found' } } }
          : { json: fixture('position') },
      ),
    );
    await game.login();
    expect(await game.position()).toEqual({ normalMsd: 1000n, gasMsd: 0n });
    expect(calls.filter((c) => c.path === '/auth/session/verify')).toHaveLength(2);
    expect(positions).toBe(2);
  });

  it('gives up with GameUnavailable if the session cannot be restored', async () => {
    const { game } = client(
      ...loginHandlers,
      on('GET', '/chasm/position', { status: 401, json: { error: { code: 'UNAUTHORIZED', message: 'nope' } } }),
    );
    await expect(game.position()).rejects.toBeInstanceOf(GameUnavailable);
  });

  it('registers a new account: sets a username, then confirms the wallet', async () => {
    let confirmed = false;
    const { game, calls } = client(
      ...loginHandlers,
      on('GET', '/auth/session/session-me', { json: { user: { username: null } } }),
      on('POST', '/user/profile/username', { json: { message: 'Username set successfully', username: 'hub' } }),
      on('GET', '/chasm/position', () => ({ json: fixture(confirmed ? 'position' : 'position-unconfirmed') })),
      on('POST', '/chasm/actions', (c) => {
        confirmed = c.body.action === 'confirm-address';
        return { json: { actionId: 'a', action: 'confirm-address', normalMsd: '0', gasMsd: '0' } };
      }),
    );
    await game.ensureRegistered('hub');
    expect(calls.find((c) => c.path === '/user/profile/username')!.body).toEqual({ username: 'hub' });
    expect(confirmed).toBe(true);
  });

  it('leaves an already registered account alone', async () => {
    const { game, calls } = client(
      ...loginHandlers,
      on('GET', '/auth/session/session-me', { json: { user: { username: 'hub' } } }),
      on('GET', '/chasm/position', { json: fixture('position') }),
    );
    await game.ensureRegistered('hub');
    expect(calls.some((c) => c.method === 'POST' && c.path !== '/auth/session/verify')).toBe(false);
  });
});
