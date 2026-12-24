'use client';

import { costMicro } from '@sm/core';
import type { Market } from '@/lib/api';
import { price, sd, usd } from '@/lib/format';

function Ladder({ levels, side, max }: { levels: [string, string][]; side: 'ask' | 'bid'; max: bigint }) {
  return (
    <ol className={`ladder ${side}`} role="table" aria-label={side === 'ask' ? 'Offers to sell' : 'Bids to buy'}>
      {/* The column names again, for screen readers: the visible ones sit outside both lists. */}
      <li className="visually-hidden" role="row">
        <span role="columnheader">Price, USDC</span>
        <span role="columnheader">Amount, Stardust</span>
        <span role="columnheader">Value, USDC</span>
      </li>
      {levels.map(([p, size]) => (
        <li key={p} role="row">
          <span className="depth" style={{ width: `${max > 0n ? Number((BigInt(size) * 100n) / max) : 0}%` }} aria-hidden="true" />
          <span className="px" role="cell">{price(p)}</span>
          <span className="qty" role="cell">{sd(size)}</span>
          <span className="qty" role="cell">{usd(costMicro(BigInt(size), BigInt(p)))}</span>
        </li>
      ))}
    </ol>
  );
}

export function OrderBook({ market }: { market: Market | null }) {
  if (!market) return <section className="panel book" aria-label="Order book"><p className="muted">Loading the market.</p></section>;

  const asks = market.asks.slice(0, 12);
  const bids = market.bids.slice(0, 12);
  const max = [...asks, ...bids].reduce((m, [, s]) => (BigInt(s) > m ? BigInt(s) : m), 0n);
  const bestAsk = asks[0] ? BigInt(asks[0][0]) : null;
  const bestBid = bids[0] ? BigInt(bids[0][0]) : null;
  const perCapsule = market.converterMsdPerCapsule ? BigInt(market.converterMsdPerCapsule) : null;

  return (
    <section className="panel book" aria-label="Order book">
      <div className="ladder-head" aria-hidden="true">
        <span>Price <i>USDC</i></span>
        <span>Amount <i>Stardust</i></span>
        <span>Value <i>USDC</i></span>
      </div>

      {asks.length === 0 ? <p className="muted empty">No offers yet.</p> : <Ladder levels={[...asks].reverse()} side="ask" max={max} />}

      <p className="spread">
        {bestAsk && bestBid ? `Spread ${price(bestAsk - bestBid)}` : bestAsk ? `Lowest offer ${price(bestAsk)}` : bestBid ? `Highest bid ${price(bestBid)}` : 'No orders'}
      </p>

      {bids.length === 0 ? <p className="muted empty">No bids yet.</p> : <Ladder levels={bids} side="bid" max={max} />}

      {perCapsule && (
        <p className="context">
          The game’s running estimate: <strong>{sd(perCapsule)} Stardust per Capsule</strong>, the item Stardust turns into at close. Not a price.
          {bestAsk && <> At the lowest offer, that much Stardust costs about {usd((costMicro(perCapsule, bestAsk) / 10_000n) * 10_000n)} USDC.</>}
        </p>
      )}
    </section>
  );
}
