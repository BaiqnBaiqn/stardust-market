import { MIN_ORDER_MSD } from './units';

/** How far below the requested amount a tag may fall: just under 1 Stardust. */
export const TAG_RANGE_MSD = 999n;

/** The smallest deposit request: leaves room for a tag below it that is still a full order. */
export const MIN_DEPOSIT_MSD = 2n * MIN_ORDER_MSD;

function randomBelow(n: bigint): bigint {
  const buf = new Uint32Array(1);
  crypto.getRandomValues(buf);
  return BigInt(buf[0]!) % n;
}

/**
 * Picks the amount a depositor must send so the receipt can be told apart from every other
 * open deposit. The game does not say who sent a receipt, so the amount is the only identifier.
 *
 * Returns an unused value in [requested - 999, requested - 1], never below the minimum order.
 * The requested amount itself is never a tag: the likeliest mistake is to send the amount you
 * typed, and that must match nobody rather than someone else. The offset is random so the
 * next tag cannot be predicted. Tags are always below the request, so someone depositing
 * their whole balance can always send it. Returns null when every candidate is in `avoid`.
 *
 * `pick(n)` returns a value in [0, n); it is a parameter so tests can fix it.
 */
export function allocateTag(
  requestedMsd: bigint,
  avoid: ReadonlySet<bigint>,
  pick: (n: bigint) => bigint = randomBelow,
): bigint | null {
  const top = requestedMsd - 1n;
  const floor = requestedMsd - TAG_RANGE_MSD > MIN_ORDER_MSD ? requestedMsd - TAG_RANGE_MSD : MIN_ORDER_MSD;
  const count = top - floor + 1n;
  if (count <= 0n) return null;
  const start = pick(count);
  for (let i = 0n; i < count; i++) {
    const tag = top - ((start + i) % count);
    if (!avoid.has(tag)) return tag;
  }
  return null;
}
