'use client';

import { useEffect, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useAccount } from 'wagmi';
import { bridgeToUsdc, readSourceBalance } from '@/lib/actions';
import { BRIDGE_STEPS, isFinished, SOURCES, type SavedBridge, type Source } from '@/lib/bridge';
import { fetchRelayQuote, fetchRelayStatus, relayCosts, relayProgress, type RelayQuote } from '@/lib/relay';
import { errorText } from '@/lib/format';
import { useNow } from '@/lib/hooks';
import { CopyField } from './Dialog';
import { fetchTokens, fromBaseUnits, maxSpend, priceVerdict, QUOTE_LIFE_MS, quoteShortfall, searchTokens, SWAP_FEE, toBaseUnits, type SwapToken } from '@/lib/swap';

const usdc = (n: bigint) => (n > 0n && n < 10_000n ? '<0.01' : fromBaseUnits(n, 6, 2));
const dollars = (n: number) => (n > 0 && n < 0.01 ? '<$0.01' : `$${n.toFixed(2)}`);
const feeOf = (amount: bigint, bps: number) => (amount * BigInt(bps)) / 10_000n;
const duration = (seconds: number) => (seconds < 90 ? 'about a minute' : `about ${Math.round(seconds / 60)} minutes`);
const sourceOf = (name: string) => SOURCES.find((s) => s.name === name)!;

const OUTCOME_LABEL = { done: 'Done', refunded: 'Refunded', stuck: 'Needs attention' } as const;

/** Where one bridge has got to: four steps, filled in as Relay reports them. Once it has ended it can be dismissed. */
export function BridgeStatus({ bridge, onDismiss }: { bridge: SavedBridge; onDismiss?: () => void }) {
  const source = sourceOf(bridge.source);
  const status = useQuery({
    queryKey: ['bridge-status', bridge.hash],
    queryFn: () => fetchRelayStatus(bridge.id),
    // Keep asking until it has ended one way or another, then stop.
    refetchInterval: (q) => (q.state.data && isFinished(relayProgress(q.state.data, source)) ? false : 5_000),
    retry: false,
  });
  const progress = relayProgress(status.data ?? null, source);
  const working = progress.outcome === 'working';
  return (
    <div className="bridge-status">
      <div className="bridge-head">
        <p>
          {bridge.amount} {bridge.symbol} from {source.label}
        </p>
        {onDismiss && !working && (
          <button type="button" className="pill" aria-label={`Dismiss the bridge of ${bridge.amount} ${bridge.symbol}`} onClick={onDismiss}>
            Dismiss
          </button>
        )}
      </div>
      <ol className={`bridge-steps ${progress.outcome}`} aria-label={progress.outcome === 'working' ? `Step ${Math.min(progress.stepsDone + 1, 4)} of 4` : OUTCOME_LABEL[progress.outcome]}>
        {BRIDGE_STEPS.map((label, i) => {
          const now = working && i === progress.stepsDone;
          return (
            <li key={label} className={i < progress.stepsDone ? 'done' : now ? 'now' : ''} aria-current={now ? 'step' : undefined}>
              {label}
            </li>
          );
        })}
      </ol>
      <p className={working || progress.outcome === 'done' ? 'hint' : 'warn'} role="status">{progress.text}</p>
      {status.isError && <p className="hint">Could not read the status. Trying again.</p>}
      <CopyField label={`Transaction on ${source.label}`} value={bridge.hash} />
    </div>
  );
}

/** Brings a token from another network to USDC in the same wallet on Base, through Relay. */
export function BridgeFlow({ source, onStarted }: { source: Source; onStarted: (bridge: SavedBridge) => void }) {
  const queryClient = useQueryClient();
  const { address } = useAccount();
  const now = useNow();
  const tokens = useQuery({ queryKey: ['swap-tokens', source.id], queryFn: () => fetchTokens(source.id), staleTime: 10 * 60_000 });
  const [search, setSearch] = useState('');
  const [token, setToken] = useState<SwapToken | null>(null);
  const [balance, setBalance] = useState<bigint | null>(null);
  const [amount, setAmount] = useState('');
  const [quote, setQuote] = useState<{ quote: RelayQuote; amount: bigint; at: number } | null>(null);
  const [step, setStep] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [accepted, setAccepted] = useState(false);
  const [balanceFailed, setBalanceFailed] = useState(false);
  // Counts bridges sent from this screen, so the balance is read again after each.
  const [sent, setSent] = useState(0);

  useEffect(() => {
    setBalance(null);
    setBalanceFailed(false);
    if (!token || !address) return;
    let stale = false;
    readSourceBalance(source, token, address).then((b) => !stale && setBalance(b), () => !stale && setBalanceFailed(true));
    return () => {
      stale = true;
    };
  }, [token, address, source, sent]);

  const value = token ? toBaseUnits(amount, token.decimals) : null;
  const fresh = quote && quote.amount === value && now.getTime() - quote.at < QUOTE_LIFE_MS ? quote.quote : null;
  const tooMuch = value !== null && balance !== null && value > balance;
  const matches = token ? [] : searchTokens(tokens.data ?? [], search);

  const pick = (t: SwapToken | null) => {
    setToken(t);
    setAccepted(false);
    setAmount('');
    setQuote(null);
    setError(null);
    setSearch('');
  };

  const getQuote = async () => {
    if (!token || !address || value === null) return;
    setError(null);
    setAccepted(false);
    setStep('Getting a quote');
    try {
      setQuote({ quote: await fetchRelayQuote(source, token, value, address, SWAP_FEE), amount: value, at: Date.now() });
    } catch (err) {
      setQuote(null);
      setError(errorText(err));
    } finally {
      setStep(null);
    }
  };

  const bridge = async () => {
    if (!token || !fresh || value === null) return;
    setError(null);
    setStep('Checking your wallet');
    try {
      const hash = await bridgeToUsdc(fresh, source, token, value, accepted, setStep);
      onStarted({ hash, id: fresh.requestId, source: source.name, symbol: token.symbol, amount: fromBaseUnits(value, token.decimals), at: Date.now() });
      setSent((n) => n + 1);
      setAmount('');
      setQuote(null);
    } catch (err) {
      setError(errorText(err));
    } finally {
      setStep(null);
      await queryClient.invalidateQueries({ queryKey: ['bridge-status'] });
    }
  };

  const costs = fresh ? relayCosts(fresh) : null;
  // Held against the least the order pays, since that is all the order promises.
  const out = costs ? { amountOut: costs.minimum.toString() } : null;
  const shortfall = out && token && value !== null ? quoteShortfall(out, token, value) : null;
  const verdict = out && token && value !== null ? priceVerdict(out, token, value) : null;
  const blockedByPrice = verdict === 'refuse' || (verdict === 'unknown' && !accepted);

  return (
    <>
      {!token ? (
        <>
          <div className="field">
            <label htmlFor="bridge-search">Token to bring over, on {source.label}</label>
            <div className="input">
              <input id="bridge-search" autoFocus placeholder="Name, symbol or address" value={search} onChange={(e) => setSearch(e.target.value)} />
            </div>
          </div>
          {tokens.isLoading && <p className="muted">Loading tokens.</p>}
          {tokens.isError && <p className="error" role="alert">{errorText(tokens.error)}</p>}
          {tokens.data && matches.length === 0 && <p className="muted">No token on {source.label} matches that. Paste its address to find one that is not listed by name.</p>}
          <ul className="choices">
            {matches.map((t) => (
              <li key={t.address}>
                <button type="button" onClick={() => pick(t)}>
                  <span>{t.symbol}</span>
                  <span className="muted">{t.verificationStatus === 'verified' ? t.name : 'Unverified token. Check the address.'}</span>
                </button>
              </li>
            ))}
          </ul>
        </>
      ) : (
        <>
          <div className="field">
            <label htmlFor="bridge-amount">
              You send{balance !== null && `, of ${fromBaseUnits(balance, token.decimals)} ${token.symbol} on ${source.label}`}
            </label>
            <div className="input">
              <input id="bridge-amount" inputMode="decimal" autoFocus placeholder="0" value={amount} onChange={(e) => setAmount(e.target.value)} />
              <button type="button" className="pill" onClick={() => pick(null)}>
                Change {token.symbol}
              </button>
              {balance !== null && (
                <button type="button" className="pill" onClick={() => setAmount(fromBaseUnits(maxSpend(token, balance, source.id), token.decimals, token.decimals))}>
                  Max
                </button>
              )}
            </div>
          </div>

          {balanceFailed && <p className="hint">Could not read your balance. You can still enter an amount.</p>}
          {tooMuch && <p className="hint">That is more {token.symbol} than this wallet holds on {source.label}.</p>}

          {costs && (
            <dl className="preview">
              <div>
                <dt>You receive about</dt>
                <dd>{fromBaseUnits(costs.expected, 6, 2)} USDC on Base</dd>
              </div>
              <div className="fine">
                <dt>Minimum, or it refunds</dt>
                <dd>{fromBaseUnits(costs.minimum, 6, 2)} USDC</dd>
              </div>
              <div className="fine">
                <dt>Takes</dt>
                <dd>{costs.seconds === null ? 'a few minutes' : duration(costs.seconds)}</dd>
              </div>
              {costs.relayUsd !== null && (
                <div className="fine">
                  <dt>Relay’s fee, included</dt>
                  <dd>{dollars(costs.relayUsd)}</dd>
                </div>
              )}
              {SWAP_FEE && value !== null && (
                <div className="fine">
                  <dt>Our fee, {SWAP_FEE.bps / 100}%, included</dt>
                  <dd>
                    {fromBaseUnits(feeOf(value, SWAP_FEE.bps), token.decimals)} {token.symbol}
                  </dd>
                </div>
              )}
              {costs.networkUsd !== null && (
                <div className="fine">
                  <dt>Network fee on {source.label}</dt>
                  <dd>{dollars(costs.networkUsd)}</dd>
                </div>
              )}
            </dl>
          )}
          {quote && !fresh && quote.amount === value && <p className="hint">That quote has expired. Get a new one.</p>}
          {(verdict === 'warn' || verdict === 'refuse') && shortfall !== null && (
            <p className="warn" role="alert">
              At its minimum this pays about {shortfall.toFixed(0)}% less than {token.symbol} is listed at.{' '}
              {verdict === 'refuse' ? 'That is too far off to offer here. Bridge fees weigh most on small amounts; try a larger one.' : 'Bridge fees weigh most on small amounts.'}
            </p>
          )}
          {verdict === 'unknown' && (
            <div className="warn" role="alert">
              <p>We could not check this price, because {token.symbol} has no listed price. Compare the USDC above with what you expect before you go on.</p>
              <label className="toggle">
                <input type="checkbox" checked={accepted} onChange={(e) => setAccepted(e.target.checked)} />
                <span>I have checked the amount I will receive.</span>
              </label>
            </div>
          )}

          {fresh ? (
            <button type="button" className="primary wide" disabled={!!step || tooMuch || blockedByPrice} onClick={bridge}>
              {step ?? `Bridge from ${source.label}`}
            </button>
          ) : (
            <button type="button" className="primary wide" disabled={!!step || value === null || tooMuch} onClick={getQuote}>
              {step ?? 'Get a quote'}
            </button>
          )}
        </>
      )}

      <p className="visually-hidden" role="status" aria-live="polite">{step ?? ''}</p>
      {error && <p className="error" role="alert">{error}</p>}
      <p className="warn">
        Bridging costs more than a swap on Base: Relay takes a fee and you pay {source.label}’s network fee.{SWAP_FEE ? ` Our fee is ${SWAP_FEE.bps / 100}%.` : ''} If it cannot be
        completed you are refunded on {source.label}, less fees.
      </p>
      <p className="hint">Bridged by Relay, not this market. The USDC goes to your wallet on Base.</p>
    </>
  );
}
