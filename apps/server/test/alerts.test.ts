import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createAlerter, LoopWatch, LowBalanceWatch, windDownAnnouncer, type Alerter } from '../src/alerts';
import type { Db } from '../src/db/client';
import { halt, onHalt } from '../src/halts';
import { credit } from '../src/ledger';
import { memoryDb } from './helpers/db';

const URL = 'https://hooks.example.com/services/T000/B000/SECRETTOKEN';
const flush = () => new Promise((r) => setTimeout(r, 10));

function recorder(): Alerter & { sent: string[] } {
  const sent: string[] = [];
  return { sent, send: (text) => void sent.push(text) };
}

describe('createAlerter', () => {
  it('posts the text under both keys, so Slack-style and Discord-style webhooks accept it', async () => {
    const calls: { url: string; init: RequestInit }[] = [];
    const alerter = createAlerter({ url: URL, fetch: async (url, init) => (calls.push({ url: String(url), init: init! }), new Response('ok')) });
    alerter.send('Trading halted: test');
    await flush();
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe(URL);
    expect(calls[0]!.init.method).toBe('POST');
    expect((calls[0]!.init.headers as Record<string, string>)['content-type']).toBe('application/json');
    const text = 'Stardust Market: Trading halted: test';
    expect(JSON.parse(calls[0]!.init.body as string)).toEqual({ text, content: text });
  });

  it('does nothing when no address is set', async () => {
    const fetch = vi.fn();
    createAlerter({ url: undefined, fetch }).send('x');
    createAlerter({ url: '', fetch }).send('x');
    await flush();
    expect(fetch).not.toHaveBeenCalled();
  });

  it('never throws into the caller, and never logs the webhook address', async () => {
    const logged: string[] = [];
    const spy = vi.spyOn(console, 'error').mockImplementation((...args) => void logged.push(args.join(' ')));
    try {
      const failures = [
        async () => { throw new Error(`fetch failed for ${URL}`); },
        async () => new Response('no', { status: 500 }),
        () => { throw new Error(`bad address ${URL}`); },
      ];
      for (const fetch of failures) {
        expect(() => createAlerter({ url: URL, fetch: fetch as any }).send('x')).not.toThrow();
      }
      await flush();
      expect(logged).toHaveLength(3);
      for (const line of logged) expect(line).not.toContain('SECRETTOKEN');
      expect(logged.some((line) => line.includes('500'))).toBe(true);
    } finally {
      spy.mockRestore();
    }
  });

  it('returns at once and gives up on a webhook that does not answer', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      let aborted = false;
      const hanging = (_url: unknown, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => init!.signal!.addEventListener('abort', () => ((aborted = true), reject(new Error('aborted')))));
      const started = Date.now();
      createAlerter({ url: URL, fetch: hanging as any, timeoutMs: 30 }).send('x');
      expect(Date.now() - started).toBeLessThan(20);
      await new Promise((r) => setTimeout(r, 80));
      expect(aborted).toBe(true);
      expect(spy).toHaveBeenCalledTimes(1);
    } finally {
      spy.mockRestore();
    }
  });
});

describe('a halt', () => {
  let db: Db;
  beforeEach(async () => {
    db = await memoryDb();
  });

  it('is reported once, with its reason, and a second halt on top of it is not', async () => {
    const seen: string[] = [];
    const off = onHalt((reason) => void seen.push(reason));
    try {
      await halt(db, 'Hub account is short');
      await halt(db, 'Something else');
      expect(seen).toEqual(['Hub account is short']);
    } finally {
      off();
    }
    await db.query(`delete from kv where key = 'halt'`);
    await halt(db, 'After unsubscribing');
    expect(seen).toHaveLength(1);
  });

  it('still halts when the listener throws', async () => {
    const off = onHalt(() => { throw new Error('listener broke'); });
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      await halt(db, 'reason');
      expect((await db.query(`select 1 from kv where key = 'halt'`)).length).toBe(1);
    } finally {
      off();
      spy.mockRestore();
    }
  });
});

describe('LoopWatch', () => {
  const T0 = 1_000_000;
  it('stays quiet for a few failures, alerts on the fifth in a row, then at most every ten minutes', () => {
    const alerter = recorder();
    const watch = new LoopWatch(alerter);
    for (let i = 0; i < 4; i++) watch.failed('chain', new Error('rpc down'), T0 + i * 3_000);
    expect(alerter.sent).toEqual([]);
    watch.failed('chain', new Error('rpc down'), T0 + 12_000);
    expect(alerter.sent).toHaveLength(1);
    expect(alerter.sent[0]).toMatch(/chain/);
    expect(alerter.sent[0]).toMatch(/5 times in a row/);
    expect(alerter.sent[0]).toMatch(/rpc down/);

    for (let i = 0; i < 100; i++) watch.failed('chain', new Error('rpc down'), T0 + 15_000 + i * 3_000);
    expect(alerter.sent).toHaveLength(1);
    watch.failed('chain', new Error('rpc down'), T0 + 12_000 + 600_000);
    expect(alerter.sent).toHaveLength(2);
  });

  it('starts counting again after a success, and counts each loop on its own', () => {
    const alerter = recorder();
    const watch = new LoopWatch(alerter);
    for (let i = 0; i < 4; i++) watch.failed('chain', new Error('x'), T0);
    watch.ok('chain');
    for (let i = 0; i < 4; i++) watch.failed('chain', new Error('x'), T0);
    for (let i = 0; i < 4; i++) watch.failed('sends', new Error('x'), T0);
    expect(alerter.sent).toEqual([]);
    watch.failed('sends', new Error('x'), T0);
    expect(alerter.sent).toHaveLength(1);
    expect(alerter.sent[0]).toMatch(/sends/);
  });

  it('keeps addresses with keys in them out of the alert', () => {
    const alerter = recorder();
    const watch = new LoopWatch(alerter);
    for (let i = 0; i < 5; i++) watch.failed('chain', new Error('HTTP request failed. URL: https://rpc.example.com/v2/RPCKEY'), T0);
    expect(alerter.sent[0]).not.toContain('RPCKEY');
  });
});

describe('LowBalanceWatch', () => {
  const MIN = 2_000_000_000_000_000n; // 0.002 ETH
  it('alerts when the balance falls below the threshold, repeats hourly, and says when it is back', () => {
    const alerter = recorder();
    const watch = new LowBalanceWatch(alerter, MIN, '0xoperator');
    watch.check(MIN, 0);
    watch.check(MIN * 2n, 300_000);
    expect(alerter.sent).toEqual([]);

    watch.check(MIN - 1n, 600_000);
    expect(alerter.sent).toHaveLength(1);
    expect(alerter.sent[0]).toMatch(/0\.001999/);
    expect(alerter.sent[0]).toMatch(/0\.002/);
    expect(alerter.sent[0]).toContain('0xoperator');
    watch.check(MIN - 2n, 900_000);
    expect(alerter.sent).toHaveLength(1);
    watch.check(MIN - 2n, 600_000 + 3_600_000);
    expect(alerter.sent).toHaveLength(2);

    watch.check(MIN * 3n, 600_000 + 3_900_000);
    expect(alerter.sent).toHaveLength(3);
    expect(alerter.sent[2]).toMatch(/topped up|back above/i);
    watch.check(MIN - 1n, 600_000 + 4_200_000);
    expect(alerter.sent).toHaveLength(4);
  });
});

describe('windDownAnnouncer', () => {
  let db: Db;
  beforeEach(async () => {
    db = await memoryDb();
  });

  it('says once when the wind-down starts and once when it finishes, even across a restart', async () => {
    const alerter = recorder();
    let announce = windDownAnnouncer(db, alerter);
    await announce('open');
    expect(alerter.sent).toEqual([]);
    await announce('closing');
    await announce('closing');
    expect(alerter.sent).toHaveLength(1);
    expect(alerter.sent[0]).toMatch(/started/);

    announce = windDownAnnouncer(db, alerter); // the server restarts mid wind-down
    await announce('closing');
    expect(alerter.sent).toHaveLength(1);
    await announce('closed');
    await announce('closed');
    expect(alerter.sent).toHaveLength(2);
    expect(alerter.sent[1]).toMatch(/finished/);
    expect(alerter.sent[1]).toMatch(/every balance/i);
    announce = windDownAnnouncer(db, alerter);
    await announce('closed');
    expect(alerter.sent).toHaveLength(2);
  });

  it('says so when it finished with balances still on the venue', async () => {
    const alerter = recorder();
    await db.tx((tx) => credit(tx, '0xalice', 5_000n));
    const announce = windDownAnnouncer(db, alerter);
    await announce('closed');
    expect(alerter.sent).toHaveLength(2);
    expect(alerter.sent[0]).toMatch(/started/);
    expect(alerter.sent[1]).toMatch(/1 balance/);
    expect(alerter.sent[1]).toMatch(/admin unreturned/);
  });
});
