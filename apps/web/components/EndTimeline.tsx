'use client';

import { useMarket } from '@/lib/hooks';

/** "27 Dec, 16:00 UTC". Always UTC, so every reader sees the same moment the game uses. */
const when = (iso: string) => {
  const d = new Date(iso).toUTCString();
  return `${d.slice(5, 11)}, ${d.slice(17, 22)} UTC`;
};

/** The event's last stretch as a bar, with the times the server last read from the game. */
export function EndTimeline() {
  const { market } = useMarket();
  const stop = market?.tradingStopsAt ? when(market.tradingStopsAt) : null;
  const final = market?.finalAt ? when(market.finalAt) : null;
  const label = stop && final ? `Trading is open until ${stop}. Leftover Stardust is sent back from then. The game stops all sends at ${final}.` : 'Trading is open, then trading stops and leftover Stardust is sent back, then the game stops all sends.';

  // Each part always has two lines, so nothing moves when the times arrive.
  return (
    <div className="timeline" role="img" aria-label={label}>
      <span className="open">
        Trading open
        <small>{stop ? `until ${stop}` : ' '}</small>
      </span>
      <span className="returns">
        Leftovers sent back
        <small>{stop ? `from ${stop}` : ' '}</small>
      </span>
      <span className="over">
        Game stops sends
        <small>{final ?? ' '}</small>
      </span>
    </div>
  );
}
