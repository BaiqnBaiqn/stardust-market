'use client';

import type { Market } from '@/lib/api';
import { useNow } from '@/lib/hooks';
import { timeLeft } from '@/lib/preview';

const EVENT_LENGTH_MS = 8 * 24 * 3600 * 1000;
const pad = (n: number) => String(n).padStart(2, '0');

/** The deadline, drawn as a band that drains toward the moment trading stops. */
export function TimeBand({ market }: { market: Market | null }) {
  const now = useNow();
  if (!market?.tradingStopsAt || !market.finalAt) return <div className="timeband timeband-empty" />;

  const stop = new Date(market.tradingStopsAt);
  const final = new Date(market.finalAt);
  const left = timeLeft(stop, now);
  const start = final.getTime() - EVENT_LENGTH_MS;
  const fraction = Math.max(0, Math.min(1, (stop.getTime() - now.getTime()) / (stop.getTime() - start)));
  const closed = market.status === 'closed' || left.over;
  const urgent = !closed && left.days === 0;

  return (
    <section className={`timeband${urgent ? ' urgent' : ''}${closed ? ' over' : ''}`} aria-label="Time left to trade">
      <div className="timeband-fill" style={{ width: `${fraction * 100}%` }} aria-hidden="true" />
      <div className="timeband-text">
        {closed ? (
          <p className="timeband-clock">Trading has closed</p>
        ) : (
          <p className="timeband-clock" suppressHydrationWarning>
            {left.days > 0 && <span>{left.days}d </span>}
            <span>{pad(left.hours)}h </span>
            <span>{pad(left.minutes)}m </span>
            <span>{pad(left.seconds)}s</span>
          </p>
        )}
        <p className="timeband-note">
          {closed
            ? 'Stardust left here is being sent back to its owners. USDC can still be withdrawn.'
            : `until trading stops, ${stop.toUTCString().slice(5, 22)} UTC. Stardust left here is sent back before the game event closes.`}
        </p>
      </div>
    </section>
  );
}
