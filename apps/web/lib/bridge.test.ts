import { describe, expect, it } from 'vitest';
import { isFinished, removeBridge, saveBridge, savedBridges, type SavedBridge } from './bridge';

describe('isFinished', () => {
  it('is true only once a bridge has ended', () => {
    expect(isFinished({ stepsDone: 1, outcome: 'working', text: '' })).toBe(false);
    for (const outcome of ['done', 'refunded', 'stuck'] as const) expect(isFinished({ stepsDone: 1, outcome, text: '' })).toBe(true);
  });
});

describe('saved bridges', () => {
  const store = () => {
    const data = new Map<string, string>();
    return { getItem: (k: string) => data.get(k) ?? null, setItem: (k: string, v: string) => void data.set(k, v), data };
  };
  const one = (n: number): SavedBridge => ({ hash: `0x${n.toString(16).padStart(64, '0')}`, id: `0x${(n + 100).toString(16).padStart(64, '0')}`, source: 'ethereum', symbol: 'USDT', amount: '100', at: n });
  it('keeps the newest first, without repeats, up to ten', () => {
    const s = store();
    for (let i = 1; i <= 12; i++) saveBridge(s, one(i));
    saveBridge(s, one(5));
    const list = savedBridges(s);
    expect(list).toHaveLength(10);
    expect(list[0]).toEqual(one(5));
    expect(list.filter((b) => b.hash === one(5).hash)).toHaveLength(1);
  });
  it('ignores anything in storage that is not a bridge', () => {
    const s = store();
    s.data.set('bridges', JSON.stringify([one(1), { hash: 'javascript:alert(1)', source: 'ethereum' }, { ...one(2), source: 'moon' }, { ...one(3), id: undefined }, { ...one(4), id: 'abc' }, null]));
    expect(savedBridges(s)).toEqual([one(1)]);
    s.data.set('bridges', 'not json');
    expect(savedBridges(s)).toEqual([]);
  });
  it('forgets one bridge and keeps the rest in order', () => {
    const s = store();
    for (let i = 1; i <= 3; i++) saveBridge(s, one(i));
    removeBridge(s, one(2).hash);
    expect(savedBridges(s)).toEqual([one(3), one(1)]);
    removeBridge(s, one(9).hash);
    expect(savedBridges(s)).toEqual([one(3), one(1)]);
  });
});
