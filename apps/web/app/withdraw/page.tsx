'use client';

/**
 * Taking USDC out with no help from the market server. Everything here comes from the wallet and
 * the contract: the balance, the pending request and both steps. Nothing on this page calls
 * /api, so it keeps working when the market is down, and nothing the market says can disable it.
 */
import { Verify } from '@/components/Verify';
import Link from 'next/link';
import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { useAccount, useConnect } from 'wagmi';
import { parseUsdc, WITHDRAW_DELAY_S } from '@sm/core';
import { CopyField } from '@/components/Dialog';
import { executeSlowWithdrawal, readVaultAccount, requestSlowWithdrawal } from '@/lib/actions';
import { errorText, shortAddress, usd } from '@/lib/format';
import { useNow } from '@/lib/hooks';
import { ownVault, slowWithdrawalState } from '@/lib/vault';
import { VAULT } from '@/lib/wagmi';

const WAIT_MINUTES = WITHDRAW_DELAY_S / 60;

function parseAmount(text: string): bigint | null {
  try {
    return text.trim() ? parseUsdc(text) : null;
  } catch {
    return null;
  }
}

export default function Withdraw() {
  const vault = ownVault(VAULT);
  const { address } = useAccount();
  const { connect, connectors, isPending: connecting, error: connectError } = useConnect();
  const now = useNow();
  const [amount, setAmount] = useState('');
  const [step, setStep] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);

  const account = useQuery({
    queryKey: ['vault-account', vault, address],
    queryFn: () => readVaultAccount(vault!, address!),
    enabled: !!vault && !!address,
    refetchInterval: 15_000,
  });

  const run = async (fn: () => Promise<void>, message: string) => {
    setError(null);
    setDone(null);
    setStep('Working');
    try {
      await fn();
      setDone(message);
      setAmount('');
    } catch (err) {
      setError(errorText(err));
    } finally {
      setStep(null);
      await account.refetch();
    }
  };

  const value = parseAmount(amount);
  const balance = account.data?.balanceMicro ?? 0n;
  const state = account.data ? slowWithdrawalState(account.data.pending, balance, Math.floor(now.getTime() / 1000)) : null;

  return (
    <div className="page guide">
      <header className="masthead">
        <div>
          <p className="wordmark">
            <Link href="/">Stardust Market</Link>
          </p>
          <p className="disclaimer">Independent. Not affiliated with or endorsed by Onchain Heroes.</p>
        </div>
        <Link href="/" className="button">
          Back to the market
        </Link>
      </header>

      <main>
        <section className="panel">
          <h1>Withdraw USDC without us</h1>
          <p>
            This page uses only your wallet and the contract on Base, so it works when the market does not.
          </p>
          <p>
            Request an amount, wait {WAIT_MINUTES} minutes, then complete it. The wait lets trades you already made be paid first. You receive what you requested, or
            your balance then if it is lower. A request cancels your open bids.
          </p>

          {!vault ? (
            <p className="blocked" role="alert">This copy of the site has no contract address set, so it cannot withdraw for you.</p>
          ) : !address ? (
            <>
              <button type="button" className="primary wide" disabled={connecting || connectors.length === 0} onClick={() => connect({ connector: connectors[0]! })}>
                {connectors.length === 0 ? 'No wallet found' : connecting ? 'Connecting' : 'Connect wallet'}
              </button>
              <p className="hint">Connect the wallet that holds the USDC in the contract. No sign-in is needed.</p>
              {connectError && <p className="error" role="alert">{errorText(connectError)}</p>}
            </>
          ) : (
            <>
              <dl className="balances">
                <div>
                  <dt>Your USDC in the contract</dt>
                  <dd>{account.data ? usd(balance) : account.isError ? 'Not read' : 'Reading'}</dd>
                </div>
                <div>
                  <dt>Wallet</dt>
                  <dd>{shortAddress(address)}</dd>
                </div>
              </dl>

              {account.isError && !account.data && (
                <>
                  <p className="error" role="alert">Could not read the contract. Check your connection and try again.</p>
                  <button type="button" className="pill" onClick={() => void account.refetch()}>
                    Try again
                  </button>
                </>
              )}

              {state?.kind === 'none' && (
                <>
                  <div className="field">
                    <label htmlFor="slow-amount">Amount to request</label>
                    <div className="input">
                      <input id="slow-amount" inputMode="decimal" placeholder="0" value={amount} onChange={(e) => setAmount(e.target.value)} />
                      <span className="unit">USDC</span>
                      <button type="button" className="pill" onClick={() => setAmount(usd(balance).replace(/,/g, ''))}>
                        Max
                      </button>
                    </div>
                  </div>
                  <button
                    type="button"
                    className="primary wide"
                    disabled={!!step || value === null || value <= 0n || value > balance}
                    onClick={() => run(() => requestSlowWithdrawal(vault, address, value!, setStep), `Requested. Come back in ${WAIT_MINUTES} minutes to complete it.`)}
                  >
                    {step ?? 'Request withdrawal'}
                  </button>
                  {balance === 0n && <p className="hint">This wallet has no USDC in the contract.</p>}
                  {value !== null && balance > 0n && value > balance && <p className="hint">That is more than this wallet has in the contract.</p>}
                </>
              )}

              {state && state.kind !== 'none' && (
                <>
                  <p suppressHydrationWarning>
                    {usd(state.paysMicro)} USDC requested.{' '}
                    {state.kind === 'ready'
                      ? 'It is ready.'
                      : `Ready in ${Math.floor(state.secondsLeft / 60)}m ${String(state.secondsLeft % 60).padStart(2, '0')}s.`}
                  </p>
                  <button
                    type="button"
                    className="primary wide"
                    disabled={!!step || state.kind !== 'ready'}
                    onClick={() => run(() => executeSlowWithdrawal(vault, address, setStep), 'Withdrawn to your wallet.')}
                  >
                    {step ?? 'Complete withdrawal'}
                  </button>
                </>
              )}

              <p className="visually-hidden" role="status" aria-live="polite">{step ?? ''}</p>
              {error && <p className="error" role="alert">{error}</p>}
              {done && <p className="done" role="status">{done}</p>}
            </>
          )}

          {vault && (
            <>
              <CopyField label="Contract" value={vault} />
              <p className="hint">
                If this site is down, use a block explorer: call requestWithdraw on this contract with the amount in millionths of a USDC, then executeWithdraw{' '}
                {WAIT_MINUTES} minutes later.
              </p>
            </>
          )}
        </section>
        <Verify />
      </main>
    </div>
  );
}
