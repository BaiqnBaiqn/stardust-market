import { describe, expect, it } from 'vitest';
import { clientKey, FixedWindowLimiter } from '../src/api/limiter';

describe('clientKey', () => {
  it('keeps an IPv4 address whole and unwraps an IPv4-mapped one', () => {
    expect(clientKey('203.0.113.7')).toBe('203.0.113.7');
    expect(clientKey('::ffff:203.0.113.7')).toBe('203.0.113.7');
  });
  it('groups IPv6 addresses by their /64, so rotating within a subnet does not help', () => {
    expect(clientKey('2001:db8:1:2:aaaa:bbbb:cccc:dddd')).toBe('2001:db8:1:2::/64');
    expect(clientKey('2001:db8:1:2::1')).toBe('2001:db8:1:2::/64');
    expect(clientKey('2001:db8:1:3::1')).toBe('2001:db8:1:3::/64');
    expect(clientKey('2001:db8::1')).toBe('2001:db8:0:0::/64');
    expect(clientKey('::1')).toBe('0:0:0:0::/64');
  });
});

describe('FixedWindowLimiter', () => {
  it('allows the ceiling per window and starts afresh in the next', () => {
    const l = new FixedWindowLimiter(3, 60_000, 100);
    expect([l.hit('a', 0), l.hit('a', 1), l.hit('a', 2), l.hit('a', 3)]).toEqual([true, true, true, false]);
    expect(l.hit('a', 60_000)).toBe(true);
  });
  it('never resets a live counter to make room: it evicts expired entries, then the oldest', () => {
    const l = new FixedWindowLimiter(1, 60_000, 2);
    l.hit('old', 0);
    l.hit('busy', 50_000);
    expect(l.hit('busy', 50_001)).toBe(false);
    // 'old' has expired by now and is evicted; 'busy' keeps its count.
    l.hit('new', 61_000);
    expect(l.hit('busy', 61_001)).toBe(false);
    expect(l.size).toBe(2);
  });
});
