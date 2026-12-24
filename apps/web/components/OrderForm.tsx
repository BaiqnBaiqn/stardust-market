'use client';

import { useMemo, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { costMicro, isValidPrice, LOT_MSD, MIN_ORDER_MSD, parseStardust, parseUsdc } from '@sm/core';
import { api, type Market, type Me } from '@/lib/api';
import { placeBid } from '@/lib/actions';
import { errorText, price as fmtPrice, sd, usd } from '@/lib/format';
import { previewBuy, previewSell, quoteBuy, quoteSell } from '@/lib/preview';
import { vaultProblem } from '@/lib/vault';
import { VAULT } from '@/lib/wagmi';
import { useEntry } from './Header';

type Side = 'buy' | 'sell';
type Mode = 'now' | 'limit';

const levels = (rows: [string, string][]): [bigint, bigint][] => rows.map(([p, s]) => [BigInt(p), BigInt(s)]);

function parse<T>(fn: (s: string) => T, s: string): T | null {
  try {
    return s.trim() ? fn(s) : null;
  } catch {
    return null;
  }
}

/** Something typed that is not a number yet and will not become one, as opposed to "12." mid-way. */
const unreadable = (s: string, parsed: bigint | null) => parsed === null && s.trim() !== '' && !/^\d+\.$/.test(s.trim());

export function OrderForm({ market, me, tradingOver }: { market: Market | null; me: Me | null | undefined; tradingOver: boolean }) {
  const queryClient = useQueryClient();
  const [side, setSide] = useState<Side>('buy');
  const [mode, setMode] = useState<Mode>('now');
  const [amount, setAmount] = useState('');
  const [limit, setLimit] = useState('');
  const [step, setStep] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);

  const feeBps = BigInt(market?.feeBps ?? '50');
  const typedMsd = parse(parseStardust, amount);
  // Orders go in steps of 0.01 Stardust, so every trade comes to a whole amount of USDC.
  const offStep = typedMsd !== null && typedMsd % LOT_MSD !== 0n;
  const msd = offStep ? null : typedMsd;
  const limitMicro = parse(parseUsdc, limit);

  const plan = useMemo(() => {
    if (!market || msd === null) return null;
    if (msd < MIN_ORDER_MSD) return { problem: 'The smallest order is 1 Stardust.' } as const;

    if (mode === 'now') {
      const q = side === 'buy' ? quoteBuy(levels(market.asks), msd) : quoteSell(levels(market.bids), msd);
      if (q.fillableMsd === 0n) {
        return { problem: side === 'buy' ? 'Nobody is selling. Place a bid instead.' : 'There are no bids. List at your own price instead.' } as const;
      }
      const receive = side === 'buy' ? q.fillableMsd - (q.fillableMsd * feeBps) / 10_000n : q.costMicro - (q.costMicro * feeBps) / 10_000n;
      return { msd: q.fillableMsd, priceMicro: q.limitPriceMicro, payOrGive: side === 'buy' ? q.costMicro : q.fillableMsd, receive, partial: q.fillableMsd < msd } as const;
    }

    if (limitMicro === null) return null;
    if (!isValidPrice(limitMicro)) return { problem: 'Price must be above zero, in steps of 0.0001 USDC.' } as const;
    if (side === 'buy') {
      const p = previewBuy(msd, limitMicro, feeBps);
      return { msd, priceMicro: limitMicro, payOrGive: p.payMicro, receive: p.receiveMsd, partial: false } as const;
    }
    const p = previewSell(msd, limitMicro, feeBps);
    return { msd, priceMicro: limitMicro, payOrGive: p.giveMsd, receive: p.receiveMicro, partial: false } as const;
  }, [market, msd, limitMicro, mode, side, feeBps]);

  const blocked = !market
    ? 'Loading the market.'
    : market.status === 'closed' || tradingOver
      ? 'Trading has closed. You can still withdraw.'
      : market.status === 'halted'
        ? 'Trading is paused while we check something. Withdrawals still work.'
        : side === 'buy' && vaultProblem(VAULT, market)
          ? `${vaultProblem(VAULT, market)}. Buying is off until this is fixed.`
        : !me
          ? null
          : !me.eligible
            ? 'This wallet cannot receive Stardust in the game yet.'
            : side === 'buy' && me.usdc.frozen
              ? 'Your USDC balance here needs a manual check before you can buy. Contact us.'
              : side === 'buy' && me.usdc.withdrawPending
                ? 'You have a USDC withdrawal pending. Complete it before buying.'
                : null;

  const shortStardust = side === 'sell' && plan && !('problem' in plan) && me && plan.msd > BigInt(me.stardust.free);

  const submit = async () => {
    if (!market || !me || !plan || 'problem' in plan) return;
    setError(null);
    setDone(null);
    setStep('Placing the order');
    try {
      const res =
        side === 'buy'
          ? await placeBid(market, me, plan.msd, plan.priceMicro, mode === 'now', setStep)
          : await api.placeAsk(plan.msd, plan.priceMicro, mode === 'now');
      const filled = res.fills.reduce((sum, f) => sum + BigInt(f.msd), 0n);
      setDone(
        filled > 0n
          ? `${side === 'buy' ? 'Bought' : 'Sold'} ${sd(filled)} Stardust. ${side === 'buy' ? 'It arrives once the payment confirms.' : 'USDC is paid to your wallet once the payment confirms.'}`
          : mode === 'now'
            ? 'Nothing filled: the book moved. Try again.'
            : `${side === 'buy' ? 'Bid' : 'Offer'} placed.`,
      );
      setAmount('');
    } catch (err) {
      setError(errorText(err));
    } finally {
      setStep(null);
      await queryClient.invalidateQueries();
    }
  };

  const entry = useEntry(me);
  // A session alone is not enough: the wallet that signed in must be the one connected now.
  const account = entry.signedIn ? me : null;
  const amountUnreadable = unreadable(amount, typedMsd);
  const priceUnreadable = mode === 'limit' && (unreadable(limit, limitMicro) || (limitMicro !== null && msd === null && !isValidPrice(limitMicro)));
  const verb = side === 'buy' ? (mode === 'now' ? 'Buy now' : 'Place bid') : mode === 'now' ? 'Sell now' : 'List for sale';
  const ready = account && plan && !('problem' in plan) && !blocked && !shortStardust && !step;
  // A button that cannot be pressed says what is missing instead of only going grey.
  const label = step ?? (!plan && !blocked ? (mode === 'limit' && msd !== null ? 'Enter a price' : 'Enter an amount') : verb);
  const settled = plan && !('problem' in plan) ? plan : null;

  return (
    <section className="panel form" aria-label="Place an order">
      <div className="switches">
        <div className="segmented" role="group" aria-label="Buy or sell">
          <button type="button" aria-pressed={side === 'buy'} className={side === 'buy' ? 'on bid' : ''} onClick={() => setSide('buy')}>
            Buy
          </button>
          <button type="button" aria-pressed={side === 'sell'} className={side === 'sell' ? 'on ask' : ''} onClick={() => setSide('sell')}>
            Sell
          </button>
        </div>
        <div className="segmented" role="group" aria-label="Price">
          <button type="button" aria-pressed={mode === 'now'} className={mode === 'now' ? 'on' : ''} onClick={() => setMode('now')}>
            Best price
          </button>
          <button type="button" aria-pressed={mode === 'limit'} className={mode === 'limit' ? 'on' : ''} onClick={() => setMode('limit')}>
            My price
          </button>
        </div>
      </div>

      <div className="field">
        <label htmlFor="order-amount">
          Amount{side === 'sell' && account && `, of your ${sd(account.stardust.free)} Stardust`}
        </label>
        <div className="input">
          <input id="order-amount" inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} />
          <span className="unit">Stardust</span>
          {side === 'sell' && account && (
            <button type="button" className="pill" onClick={() => setAmount(sd(BigInt(account.stardust.free) - (BigInt(account.stardust.free) % LOT_MSD)).replace(/,/g, ''))}>
              Max
            </button>
          )}
        </div>
      </div>

      {mode === 'limit' && (
        <div className="field">
          <label htmlFor="order-price">Price per Stardust</label>
          <div className="input">
            <input id="order-price" inputMode="decimal" placeholder="0.0300" value={limit} onChange={(e) => setLimit(e.target.value)} />
            <span className="unit">USDC</span>
          </div>
        </div>
      )}

      {/* The rows are always here, empty until there is something to show, so typing moves nothing. */}
      <dl className="preview">
        <div>
          <dt>{side === 'buy' ? 'You pay' : 'You give'}</dt>
          <dd className={settled ? undefined : 'idle'}>
            {side === 'buy' ? `${settled ? usd(settled.payOrGive) : '0'} USDC` : `${settled ? sd(settled.payOrGive) : '0'} Stardust`}
          </dd>
        </div>
        <div>
          <dt>You receive</dt>
          <dd className={settled ? undefined : 'idle'}>
            {side === 'buy' ? `${settled ? sd(settled.receive) : '0'} Stardust` : `${settled ? usd(settled.receive) : '0'} USDC`}
          </dd>
        </div>
        {side === 'buy' && (
          <div className="fine">
            <dt>Set aside in the contract</dt>
            <dd className={settled ? undefined : 'idle'}>{settled ? usd(costMicro(settled.msd, settled.priceMicro) + 1_000n) : '0'} USDC</dd>
          </div>
        )}
        <div className="fine">
          <dt>{mode === 'now' ? 'Worst price' : 'Price'}</dt>
          <dd className={settled ? undefined : 'idle'}>{settled ? fmtPrice(settled.priceMicro) : '0.0000'} USDC</dd>
        </div>
        <div className="fine">
          <dt>Our fee, included</dt>
          <dd>0.5% of the {side === 'buy' ? 'Stardust' : 'USDC'}</dd>
        </div>
      </dl>

      {account ? (
        <button type="button" className={`primary wide ${side === 'buy' ? 'bid' : 'ask'}`} disabled={!ready} onClick={submit}>
          {label}
        </button>
      ) : (
        <button type="button" className="primary wide" disabled={entry.disabled} onClick={entry.act}>
          {/^(Connect wallet|Sign in)$/.test(entry.label) ? `${entry.label} to trade` : entry.label}
        </button>
      )}

      {/* Everything that comes and goes sits under the button, so the button stays put. */}
      <p className="visually-hidden" role="status" aria-live="polite">{step ?? ''}</p>
      {!account && entry.error && <p className="error" role="alert">{entry.error}</p>}
      {blocked && <p className="blocked">{blocked}</p>}
      {offStep && <p className="hint">Amounts go in steps of 0.01 Stardust.</p>}
      {amountUnreadable && <p className="hint">Enter the amount as a number with up to 2 decimals, such as 12.5.</p>}
      {priceUnreadable && <p className="hint">Enter the price as a number above zero with up to 4 decimals, such as 0.0305.</p>}
      {plan && 'problem' in plan && <p className="hint">{plan.problem}</p>}
      {settled?.partial && <p className="hint">The book can only fill {sd(settled.msd)} Stardust. The order will be for that amount.</p>}
      {shortStardust && <p className="hint">You have {sd(me!.stardust.free)} Stardust here. Deposit more to sell this much.</p>}
      {side === 'buy' && mode === 'limit' && (
        <p className="hint">Your USDC sits in the contract while a bid is open. Anything unspent is yours to withdraw.</p>
      )}
      {side === 'buy' && mode === 'now' && <p className="hint">If your USDC in the contract is short, your wallet asks to deposit the difference first.</p>}
      {error && <p className="error" role="alert">{error}</p>}
      {done && <p className="done" role="status">{done}</p>}
    </section>
  );
}
