'use client';

import { useEffect, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useAccount } from 'wagmi';
import { readHoldings, readTokenBalance, swapToUsdc } from '@/lib/actions';
import { errorText } from '@/lib/format';
import { useNow } from '@/lib/hooks';
import { fetchQuote, fetchTokens, fromBaseUnits, heldTokens, maxSpend, minimumOut, priceVerdict, QUOTE_LIFE_MS, quoteCosts, quoteShortfall, searchTokens, SWAP_FEE, toBaseUnits, type Quote, type SwapToken } from '@/lib/swap';
import { removeBridge, saveBridge, savedBridges, SOURCES, type SavedBridge, type Source } from '@/lib/bridge';
import { BRIDGE_ENABLED } from '@/lib/wagmi';
import { BridgeFlow, BridgeStatus } from './Bridge';
import { Dialog } from './Dialog';

const usdc = (n: bigint) => (n > 0n && n < 10_000n ? '<0.01' : fromBaseUnits(n, 6, 2));
const dollars = (n: number) => (n > 0 && n < 0.01 ? '<$0.01' : `$${n.toFixed(2)}`);

/** Swaps a token the wallet holds on Base into USDC, through KyberSwap. The USDC lands in the wallet. */
export function SwapDialog({ onClose }: { onClose: () => void }) {
  const { address } = useAccount();
  const [source, setSource] = useState<Source | null>(null);
  const [bridges, setBridges] = useState<SavedBridge[]>([]);
  useEffect(() => {
    if (BRIDGE_ENABLED) setBridges(savedBridges(window.localStorage));
  }, []);
  const started = (bridge: SavedBridge) => {
    saveBridge(window.localStorage, bridge);
    setBridges(savedBridges(window.localStorage));
  };
  const dismiss = (hash: string) => {
    removeBridge(window.localStorage, hash);
    setBridges(savedBridges(window.localStorage));
  };
  return (
    <Dialog title="Swap to USDC" onClose={onClose}>
      {/* Bridges already under way come first, whichever network is chosen below. */}
      {BRIDGE_ENABLED && bridges.map((b) => <BridgeStatus key={b.hash} bridge={b} onDismiss={() => dismiss(b.hash)} />)}
      {BRIDGE_ENABLED && address && (
        <div className="segmented" role="group" aria-label="Network your token is on">
          <button type="button" aria-pressed={!source} className={source ? '' : 'on'} onClick={() => setSource(null)}>
            Base
          </button>
          {SOURCES.map((s) => (
            <button key={s.name} type="button" aria-pressed={source === s} className={source === s ? 'on' : ''} onClick={() => setSource(s)}>
              {s.label}
            </button>
          ))}
        </div>
      )}
      {source ? <BridgeFlow key={source.name} source={source} onStarted={started} /> : <SwapFlow />}
    </Dialog>
  );
}

function SwapFlow() {
  const queryClient = useQueryClient();
  const { address } = useAccount();
  const now = useNow();
  const tokens = useQuery({ queryKey: ['swap-tokens'], queryFn: () => fetchTokens(), staleTime: 10 * 60_000 });
  const holdings = useQuery({
    queryKey: ['swap-holdings', address],
    queryFn: () => readHoldings(tokens.data!, address!),
    enabled: !!tokens.data && !!address,
    staleTime: 30_000,
  });
  const [search, setSearch] = useState('');
  const [token, setToken] = useState<SwapToken | null>(null);
  const [balance, setBalance] = useState<bigint | null>(null);
  const [amount, setAmount] = useState('');
  const [quote, setQuote] = useState<{ quote: Quote; amount: bigint; at: number } | null>(null);
  const [step, setStep] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);
  const [accepted, setAccepted] = useState(false);
  const [balanceFailed, setBalanceFailed] = useState(false);

  useEffect(() => {
    setBalance(null);
    setBalanceFailed(false);
    if (!token || !address) return;
    let stale = false;
    readTokenBalance(token, address).then((b) => !stale && setBalance(b), () => !stale && setBalanceFailed(true));
    return () => {
      stale = true;
    };
  }, [token, address, done]);

  const value = token ? toBaseUnits(amount, token.decimals) : null;
  const fresh = quote && quote.amount === value && now.getTime() - quote.at < QUOTE_LIFE_MS ? quote.quote : null;
  const tooMuch = value !== null && balance !== null && value > balance;
  const typed = search.trim() !== '';
  const matches = token || !typed ? [] : searchTokens(tokens.data ?? [], search);
  const held = token || typed || !holdings.data ? [] : heldTokens(tokens.data ?? [], holdings.data);
  const balanceOf = (t: SwapToken) => holdings.data?.get(t.address.toLowerCase()) ?? 0n;

  const pick = (t: SwapToken | null) => {
    setToken(t);
    setAccepted(false);
    setAmount('');
    setQuote(null);
    setError(null);
    setDone(null);
    setSearch('');
  };

  const getQuote = async () => {
    if (!token || !address || value === null) return;
    setError(null);
    setDone(null);
    setAccepted(false);
    setStep('Getting a quote');
    try {
      setQuote({ quote: await fetchQuote(token, value, address), amount: value, at: Date.now() });
    } catch (err) {
      setQuote(null);
      setError(errorText(err));
    } finally {
      setStep(null);
    }
  };

  const swap = async () => {
    if (!token || !fresh || value === null) return;
    setError(null);
    setStep('Checking your wallet');
    try {
      await swapToUsdc(fresh, token, value, accepted, setStep);
      setDone(`Swapped. At least ${fromBaseUnits(minimumOut(fresh), 6, 2)} USDC is now in your wallet on Base.`);
      setAmount('');
      setQuote(null);
    } catch (err) {
      setError(errorText(err));
    } finally {
      setStep(null);
      await queryClient.invalidateQueries();
    }
  };

  const costs = fresh ? quoteCosts(fresh, SWAP_FEE) : null;
  const shortfall = fresh && token && value !== null ? quoteShortfall(fresh, token, value) : null;
  const verdict = fresh && token && value !== null ? priceVerdict(fresh, token, value) : null;
  const blockedByPrice = verdict === 'refuse' || (verdict === 'unknown' && !accepted);

  return (
    <>
      {!address ? (
        <p className="muted">Connect your wallet to swap.</p>
      ) : !token ? (
        <>
          <div className="field">
            <label htmlFor="swap-search">{typed ? 'Token to swap, on Base' : 'Your tokens on Base'}</label>
            <div className="input">
              <input id="swap-search" autoFocus placeholder="Name, symbol or address" value={search} onChange={(e) => setSearch(e.target.value)} />
            </div>
          </div>
          {tokens.isError && <p className="error" role="alert">{errorText(tokens.error)}</p>}
          {!typed && (tokens.isLoading || holdings.isLoading) && <p className="muted">Checking your wallet.</p>}
          {!typed && holdings.isError && <p className="muted">Could not read your wallet. Search for your token instead.</p>}
          {!typed && holdings.data && held.length === 0 && <p className="muted">This wallet holds nothing to swap on Base. Search to check a token that is not listed.</p>}
          {typed && tokens.data && matches.length === 0 && <p className="muted">No token on Base matches that. Paste its address to find one that is not listed by name.</p>}
          <ul className="choices">
            {held.map(({ token: t, balance: b }) => (
              <li key={t.address}>
                <button type="button" onClick={() => pick(t)}>
                  <span>{t.symbol}</span>
                  <span className="muted">{fromBaseUnits(b, t.decimals)}</span>
                </button>
              </li>
            ))}
            {matches.map((t) => (
              <li key={t.address}>
                <button type="button" onClick={() => pick(t)}>
                  <span>{t.symbol}</span>
                  <span className="muted">
                    {t.verificationStatus !== 'verified' ? 'Unverified token. Check the address.' : balanceOf(t) > 0n ? `${fromBaseUnits(balanceOf(t), t.decimals)} in your wallet` : t.name}
                  </span>
                </button>
              </li>
            ))}
          </ul>
        </>
      ) : (
        <>
          <div className="field">
            <label htmlFor="swap-amount">
              You swap{balance !== null && `, of ${fromBaseUnits(balance, token.decimals)} ${token.symbol} in your wallet`}
            </label>
            <div className="input">
              <input id="swap-amount" inputMode="decimal" autoFocus placeholder="0" value={amount} onChange={(e) => setAmount(e.target.value)} />
              <button type="button" className="pill" onClick={() => pick(null)}>
                Change {token.symbol}
              </button>
              {balance !== null && (
                <button type="button" className="pill" onClick={() => setAmount(fromBaseUnits(maxSpend(token, balance), token.decimals, token.decimals))}>
                  Max
                </button>
              )}
            </div>
          </div>

          {balanceFailed && <p className="hint">Could not read your balance. You can still enter an amount.</p>}
          {tooMuch && <p className="hint">That is more {token.symbol} than this wallet holds on Base.</p>}

          {fresh && costs && (
            <dl className="preview">
              <div>
                <dt>You receive about</dt>
                <dd>{fromBaseUnits(BigInt(fresh.amountOut), 6, 2)} USDC</dd>
              </div>
              <div className="fine">
                <dt>Minimum, or it cancels</dt>
                <dd>{fromBaseUnits(minimumOut(fresh), 6, 2)} USDC</dd>
              </div>
              {SWAP_FEE && (
                <div className="fine">
                  <dt>Our fee, {SWAP_FEE.bps / 100}%, included</dt>
                  <dd>{usdc(costs.feeUsdc)} USDC</dd>
                </div>
              )}
              <div className="fine">
                <dt>Network fee</dt>
                <dd>{dollars(costs.networkUsd)}</dd>
              </div>
            </dl>
          )}
          {quote && !fresh && quote.amount === value && <p className="hint">That quote has expired. Get a new one.</p>}
          {(verdict === 'warn' || verdict === 'refuse') && shortfall !== null && (
            <p className="warn" role="alert">
              This swap pays about {shortfall.toFixed(0)}% less than {token.symbol} is listed at.{' '}
              {verdict === 'refuse' ? 'That is too far off to offer here. Try a smaller amount.' : 'Exchanges on Base may not have much of it; a smaller amount can get a better price.'}
            </p>
          )}
          {verdict === 'unknown' && (
            <div className="warn" role="alert">
              <p>We could not check this price, because {token.symbol} has no listed price. Compare the USDC above with what you expect before you swap.</p>
              <label className="toggle">
                <input type="checkbox" checked={accepted} onChange={(e) => setAccepted(e.target.checked)} />
                <span>I have checked the amount I will receive.</span>
              </label>
            </div>
          )}

          {fresh ? (
            <button type="button" className="primary wide" disabled={!!step || tooMuch || blockedByPrice} onClick={swap}>
              {step ?? 'Swap'}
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
      {done && <p className="done" role="status">{done}</p>}
      <p className="hint">
        Swapped by KyberSwap, not this market. {SWAP_FEE ? `Our fee is ${SWAP_FEE.bps / 100}% of the USDC.` : 'We add no fee.'} The USDC goes to your wallet.
      </p>
    </>
  );
}
