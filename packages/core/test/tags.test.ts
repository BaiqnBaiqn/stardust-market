import { describe, expect, it } from 'vitest';
import { allocateTag } from '../src/index';

const first = () => 0n;

describe('allocateTag', () => {
  it('never issues the requested amount itself, so sending the amount you typed cannot match a tag', () => {
    for (let i = 0; i < 200; i++) expect(allocateTag(250_000n, new Set())).not.toBe(250_000n);
    const open = new Set<bigint>();
    for (let i = 0; i < 999; i++) open.add(allocateTag(250_000n, open)!);
    expect(open.has(250_000n)).toBe(false);
    expect(open.size).toBe(999);
  });

  it('stays below the requested amount, so a whole balance can always be sent', () => {
    const open = new Set<bigint>();
    for (let i = 0; i < 50; i++) {
      const tag = allocateTag(250_000n, open)!;
      expect(tag).toBeLessThan(250_000n);
      expect(tag).toBeGreaterThan(249_000n);
      open.add(tag);
    }
    expect(open.size).toBe(50);
  });

  it('picks the offset at random, so nobody can predict or park on the next tag', () => {
    expect(allocateTag(250_000n, new Set(), () => 0n)).toBe(249_999n);
    expect(allocateTag(250_000n, new Set(), () => 400n)).toBe(249_599n);
    expect(allocateTag(250_000n, new Set(), () => 998n)).toBe(249_001n);
  });

  it('skips amounts already in use, wrapping round the range', () => {
    expect(allocateTag(250_000n, new Set([249_999n]), first)).toBe(249_998n);
    expect(allocateTag(250_000n, new Set([249_001n]), () => 998n)).toBe(249_999n);
  });

  it('returns null when all 999 candidates are taken', () => {
    const open = new Set<bigint>();
    for (let i = 1n; i < 1000n; i++) open.add(250_000n - i);
    expect(allocateTag(250_000n, open)).toBeNull();
  });

  it('never returns less than the minimum order of 1 Stardust', () => {
    const open = new Set<bigint>();
    for (;;) {
      const tag = allocateTag(1_200n, open);
      if (tag === null) break;
      expect(tag).toBeGreaterThanOrEqual(1_000n);
      open.add(tag);
    }
    expect(open.size).toBe(200);
    expect(allocateTag(1_000n, new Set())).toBeNull();
  });
});
