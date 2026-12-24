/** A coarse per-client request ceiling, kept in memory. */

function expandIpv6(ip: string): string[] | null {
  const [head = '', tail] = ip.split('::');
  const left = head ? head.split(':') : [];
  const right = tail ? tail.split(':') : [];
  if (tail === undefined) return left.length === 8 ? left : null;
  const missing = 8 - left.length - right.length;
  if (missing < 0) return null;
  return [...left, ...Array<string>(missing).fill('0'), ...right];
}

/**
 * The identity a client is rate-limited under. An IPv6 subscriber controls a whole /64, so the
 * full address would be a fresh identity on every request; group by the prefix instead.
 */
export function clientKey(ip: string): string {
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(ip);
  if (mapped) return mapped[1]!;
  if (!ip.includes(':')) return ip;
  const groups = expandIpv6(ip);
  if (!groups) return ip;
  return `${groups.slice(0, 4).map((g) => g.replace(/^0+(?=.)/, '').toLowerCase()).join(':')}::/64`;
}

export class FixedWindowLimiter {
  private readonly hits = new Map<string, { windowStart: number; count: number }>();

  constructor(
    private readonly max: number,
    private readonly windowMs: number,
    private readonly maxKeys = 50_000,
  ) {}

  get size(): number {
    return this.hits.size;
  }

  /** Records a request. Returns false when the key is over its ceiling for this window. */
  hit(key: string, now: number): boolean {
    const entry = this.hits.get(key);
    if (entry && now - entry.windowStart < this.windowMs) return ++entry.count <= this.max;

    this.hits.delete(key);
    if (this.hits.size >= this.maxKeys) this.makeRoom(now);
    this.hits.set(key, { windowStart: now, count: 1 });
    return true;
  }

  /**
   * Frees at least one slot in constant amortised time. Entries are (re)inserted whenever their
   * window starts, so the map's insertion order is oldest window first: expired entries are all
   * at the front. Pop those, and if the front is still live, pop just that one. A full scan here
   * would let a flood of new keys turn every request into an O(n) sweep.
   */
  private makeRoom(now: number): void {
    let freed = 0;
    for (const [key, entry] of this.hits) {
      const expired = now - entry.windowStart >= this.windowMs;
      if (!expired && freed > 0) break;
      this.hits.delete(key);
      freed++;
      if (!expired) break;
    }
  }
}
