import { beforeEach, describe, expect, it } from 'vitest';
import { isRateLimit, MirrorWatch } from '../src/chain/mirror-watch';
import type { Db } from '../src/db/client';
import { haltState } from '../src/halts';
import { memoryDb } from './helpers/db';

const T0 = new Date('2026-12-20T12:00:00.000Z');
const at = (seconds: number) => new Date(T0.getTime() + seconds * 1000);

let db: Db;
beforeEach(async () => {
  db = await memoryDb();
});

describe('MirrorWatch', () => {
  it('does nothing while the mirror keeps reaching the chain head', async () => {
    const watch = new MirrorWatch(T0);
    for (let s = 3; s <= 900; s += 3) watch.caughtUp(at(s));
    expect(await watch.check(db, at(901))).toBe(true);
    expect((await haltState(db)).halted).toBe(false);
  });

  it('halts trading once the mirror has not reached the head for five minutes', async () => {
    await db.query(`insert into kv (key, value) values ('vault_block', '"1234"'::jsonb)`);
    const watch = new MirrorWatch(T0);
    watch.caughtUp(at(60));
    expect(await watch.check(db, at(60 + 299))).toBe(true);
    expect((await haltState(db)).halted).toBe(false);

    expect(await watch.check(db, at(60 + 301))).toBe(false);
    const state = await haltState(db);
    expect(state.halted).toBe(true);
    expect(state.reason).toMatch(/mirror/i);
    expect(state.reason).toMatch(/1234/);
    expect(state.reason).toMatch(/5 minutes/);
  });

  it('gives a server that has just started the same five minutes to catch up', async () => {
    const watch = new MirrorWatch(T0);
    expect(await watch.check(db, at(299))).toBe(true);
    expect(await watch.check(db, at(301))).toBe(false);
    expect((await haltState(db)).reason).toMatch(/not started/);
  });

  it('is fine again once the mirror catches up; the halt itself stays for the owner to clear', async () => {
    const watch = new MirrorWatch(T0);
    await watch.check(db, at(301));
    watch.caughtUp(at(400));
    expect(await watch.check(db, at(410))).toBe(true);
    expect((await haltState(db)).halted).toBe(true);
  });
});

describe('MirrorWatch.state', () => {
  const later = (ms: number) => new Date(T0.getTime() + ms);
  it('is ok while the mirror keeps up, whatever one pass said', () => {
    const watch = new MirrorWatch(T0);
    watch.failed(Object.assign(new Error('HTTP request failed'), { status: 429 }));
    expect(watch.state(later(30_000))).toBe('ok');
  });
  it('says the limit is why once passes have failed on it for a while', () => {
    const watch = new MirrorWatch(T0);
    watch.failed(Object.assign(new Error('HTTP request failed'), { status: 429 }));
    expect(watch.state(later(60_000))).toBe('limited');
  });
  it('says only that it is behind when the reason is anything else', () => {
    const watch = new MirrorWatch(T0);
    watch.failed(new Error('socket hang up'));
    expect(watch.state(later(60_000))).toBe('behind');
    expect(new MirrorWatch(T0).state(later(60_000))).toBe('behind');
  });
  it('clears as soon as a pass reaches the head', () => {
    const watch = new MirrorWatch(T0);
    watch.failed(Object.assign(new Error('x'), { status: 429 }));
    watch.caughtUp(later(60_000));
    expect(watch.state(later(61_000))).toBe('ok');
    expect(watch.state(later(120_000))).toBe('behind');
  });
});

describe('isRateLimit', () => {
  it('knows a refusal for asking too much, however deep it is wrapped', () => {
    expect(isRateLimit(Object.assign(new Error('HTTP request failed'), { status: 429 }))).toBe(true);
    expect(isRateLimit(new Error('Your app has exceeded its compute units per second capacity'))).toBe(true);
    expect(isRateLimit(new Error('Monthly capacity limit exceeded'))).toBe(true);
    expect(isRateLimit(new Error('outer', { cause: new Error('mid', { cause: Object.assign(new Error('inner'), { status: 429 }) }) }))).toBe(true);
  });
  it('does not mistake other failures for one', () => {
    expect(isRateLimit(new Error('socket hang up'))).toBe(false);
    expect(isRateLimit(Object.assign(new Error('bad gateway'), { status: 502 }))).toBe(false);
    expect(isRateLimit(new Error('block 4290000 not found'))).toBe(false);
    expect(isRateLimit(undefined)).toBe(false);
  });
});
