'use client';

import Link from 'next/link';
import { useEffect, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { MIN_DEPOSIT_MSD, MIN_ORDER_MSD, parseStardust, parseUsdc, WITHDRAW_DELAY_S } from '@sm/core';
import { api, type DepositIntent, type Market, type Me } from '@/lib/api';
import { depositUsdc, readWalletUsdc, withdrawUsdcFast } from '@/lib/actions';
import { errorText, sd, usd } from '@/lib/format';
import { useNow } from '@/lib/hooks';
import { lateDeposit, timeLeft } from '@/lib/preview';
import { CopyField, Dialog } from './Dialog';
import { useEntry } from './Header';
import { SwapDialog } from './Swap';
import { CHAIN_ID } from '@/lib/wagmi';
import { BASE_CHAIN_ID } from '@/lib/swap';

function parse<T>(fn: (s: string) => T, s: string): T | null {
  try {
    return s.trim() ? fn(s) : null;
  } catch {
    return null;
  }
}

function UsdcDeposit({ market, me }: { market: Market; me: Me }) {
  const queryClient = useQueryClient();
  const [amount, setAmount] = useState('');
  const [wallet, setWallet] = useState<bigint | null>(null);
  const [step, setStep] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);
  const value = parse(parseUsdc, amount);

  useEffect(() => {
    let stale = false;
    readWalletUsdc(market, me.address as `0x${string}`).then((b) => !stale && setWallet(b), () => undefined);
    return () => {
      stale = true;
    };
  }, [market, me.address, done]);

  const deposit = async () => {
    if (value === null) return;
    setError(null);
    setDone(null);
    setStep('Checking your wallet');
    try {
      await depositUsdc(market, me, value, setStep);
      setDone(`Deposited. ${usd(value)} USDC is now yours in the contract.`);
      setAmount('');
    } catch (err) {
      setError(errorText(err));
    } finally {
      setStep(null);
      await queryClient.invalidateQueries();
    }
  };
  const tooMuch = value !== null && wallet !== null && value > wallet;

  return (
    <>
      <div className="field">
        <label htmlFor="deposit-usdc">Amount{wallet !== null && `, of ${usd(wallet)} USDC in your wallet`}</label>
        <div className="input">
          <input id="deposit-usdc" inputMode="decimal" autoFocus placeholder="0" value={amount} onChange={(e) => setAmount(e.target.value)} />
          <span className="unit">USDC</span>
          {wallet !== null && (
            <button type="button" className="pill" onClick={() => setAmount(usd(wallet).replace(/,/g, ''))}>
              Max
            </button>
          )}
        </div>
      </div>
      {tooMuch && <p className="hint">That is more USDC than this wallet holds on Base.</p>}
      <p className="hint">Goes from your wallet into the contract on Base. Optional: buying deposits what an order needs.</p>
      <button type="button" className="primary wide" disabled={!!step || value === null || value <= 0n || tooMuch} onClick={deposit}>
        {step ?? 'Deposit USDC'}
      </button>
      <p className="visually-hidden" role="status" aria-live="polite">{step ?? ''}</p>
      {error && <p className="error" role="alert">{error}</p>}
      {done && <p className="done" role="status">{done}</p>}
    </>
  );
}

function DepositDialog({ market, me, onClose }: { market: Market; me: Me; onClose: () => void }) {
  const now = useNow();
  const [what, setWhat] = useState<'stardust' | 'usdc'>('stardust');
  const [amount, setAmount] = useState('');
  const [intent, setIntent] = useState<DepositIntent | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const deposits = useQuery({ queryKey: ['deposits'], queryFn: api.deposits, refetchInterval: 5_000, enabled: !!intent });
  const status = deposits.data?.deposits.find((d) => d.id === intent?.id)?.status;
  const msd = parse(parseStardust, amount);
  // Close to the end there may be no time to send Stardust back, so the depositor is told and must agree.
  const late = lateDeposit(market, now);
  const [agreed, setAgreed] = useState(false);
  const utc = (d: Date) => `${d.toUTCString().slice(17, 22)} UTC`;

  const create = async () => {
    if (msd === null) return;
    setBusy(true);
    setError(null);
    try {
      setIntent(await api.createDeposit(msd));
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  };

  if (!intent) {
    return (
      <Dialog title="Deposit" onClose={onClose}>
        <div className="segmented" role="group" aria-label="What to deposit">
          <button type="button" aria-pressed={what === 'stardust'} className={what === 'stardust' ? 'on' : ''} onClick={() => setWhat('stardust')}>
            Stardust
          </button>
          <button type="button" aria-pressed={what === 'usdc'} className={what === 'usdc' ? 'on' : ''} onClick={() => setWhat('usdc')}>
            USDC
          </button>
        </div>
        {what === 'usdc' ? (
          <UsdcDeposit market={market} me={me} />
        ) : (
          <>
        <p>We give you an exact amount to send in the game.</p>
        <div className="field">
          <label htmlFor="deposit-amount">Amount</label>
          <div className="input">
            <input id="deposit-amount" inputMode="decimal" autoFocus placeholder="0" value={amount} onChange={(e) => setAmount(e.target.value)} />
            <span className="unit">Stardust</span>
          </div>
        </div>
        {msd !== null && msd < MIN_DEPOSIT_MSD && <p className="hint">The smallest deposit is 2 Stardust.</p>}
        <p className="hint">Stardust that came from Gas cannot be sent in the game, so it cannot be deposited.</p>
        {late && (
          <div className="warn late" role="alert">
            <p>
              <strong>The game stops all sends at {utc(late.final)}.</strong> Trading here stops at {utc(late.stop)},{' '}
              {late.minutesToStop >= 60 ? `${Math.floor(late.minutesToStop / 60)}h ${late.minutesToStop % 60}m` : `${late.minutesToStop} minutes`} from now.
            </p>
            <p>
              Stardust you deposit now is at your own risk. Selling it for USDC or withdrawing it before trading stops is your responsibility. We send back what is
              left, but cannot promise it arrives in time. Stardust still here when the game stops sends is lost.
            </p>
            <label className="toggle">
              <input type="checkbox" checked={agreed} onChange={(e) => setAgreed(e.target.checked)} />
              <span>I understand. Getting my Stardust out in time is up to me.</span>
            </label>
          </div>
        )}
        <button type="button" className="primary wide" disabled={busy || msd === null || msd < MIN_DEPOSIT_MSD || (late !== null && !agreed)} onClick={create}>
          {busy ? 'Reserving' : 'Get the amount to send'}
        </button>
        {error && <p className="error" role="alert">{error}</p>}
          </>
        )}
      </Dialog>
    );
  }

  const left = timeLeft(new Date(intent.expiresAt), now);
  const credited = status === 'credited';
  const expired = !credited && (status === 'expired' || left.over);
  // While the amount is live, Escape does not close this: the amount exists nowhere else.
  return (
    <Dialog title={expired ? 'This amount has expired' : 'Send this exact amount'} onClose={onClose} held={!credited && !expired}>
      {credited ? (
        <p className="done" role="status">Received. {sd(intent.tagMsd)} Stardust is now on your balance here.</p>
      ) : expired ? (
        <>
          <p className="warn" role="alert">This amount has expired. Do not send it: it would not be credited automatically.</p>
          <button type="button" className="primary wide" onClick={() => (setIntent(null), setAmount(''))}>
            Start a new deposit
          </button>
        </>
      ) : (
        <>
          <p>
            In the game, open <strong>Send Stardust</strong> and send <strong>exactly</strong> this amount to this player. The amount is how we know the deposit is
            yours.
          </p>
          <CopyField label="Amount" value={sd(intent.tagMsd).replace(/,/g, '')} display={`${sd(intent.tagMsd)} Stardust`} />
          <CopyField label="Send to" value={intent.hubAddress} />
          <p className="warn">Send a different amount and it will not be credited automatically. It then needs a manual check, which can take hours.</p>
          <p className="hint" suppressHydrationWarning>
            Waiting for it to arrive. This amount is reserved for you for another {left.minutes}m {String(left.seconds).padStart(2, '0')}s. Keep this open until then.
          </p>
        </>
      )}
    </Dialog>
  );
}

function WithdrawDialog({ market, me, onClose }: { market: Market; me: Me; onClose: () => void }) {
  const queryClient = useQueryClient();
  const [what, setWhat] = useState<'stardust' | 'usdc'>(BigInt(me.stardust.free) > 0n ? 'stardust' : 'usdc');
  const [amount, setAmount] = useState('');
  const [step, setStep] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);

  const availableUsdc = BigInt(me.usdc.vault) - BigInt(me.usdc.hold);
  const value = what === 'stardust' ? parse(parseStardust, amount) : parse(parseUsdc, amount);
  const max = what === 'stardust' ? BigInt(me.stardust.free) : availableUsdc;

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
      await queryClient.invalidateQueries();
    }
  };

  return (
    <Dialog title="Withdraw" onClose={onClose}>
      <div className="segmented" role="group" aria-label="What to withdraw">
        <button type="button" aria-pressed={what === 'stardust'} className={what === 'stardust' ? 'on' : ''} onClick={() => (setWhat('stardust'), setAmount(''))}>
          Stardust
        </button>
        <button type="button" aria-pressed={what === 'usdc'} className={what === 'usdc' ? 'on' : ''} onClick={() => (setWhat('usdc'), setAmount(''))}>
          USDC
        </button>
      </div>

      <div className="field">
        <label htmlFor="withdraw-amount">Amount, of {what === 'stardust' ? `${sd(max)} Stardust` : `${usd(max)} USDC`} here</label>
        <div className="input">
          <input id="withdraw-amount" inputMode="decimal" placeholder="0" value={amount} onChange={(e) => setAmount(e.target.value)} />
          <span className="unit">{what === 'stardust' ? 'Stardust' : 'USDC'}</span>
          <button type="button" className="pill" onClick={() => setAmount((what === 'stardust' ? sd(max) : usd(max)).replace(/,/g, ''))}>
            Max
          </button>
        </div>
      </div>
      {value !== null && value > max && <p className="hint">That is more than you have here.</p>}
      <p className="visually-hidden" role="status" aria-live="polite">{step ?? ''}</p>

      {what === 'stardust' ? (
        <>
          <p className="hint">Sent to your game account, usually within a minute.</p>
          <button
            type="button"
            className="primary wide"
            disabled={!!step || value === null || value <= 0n || value > max}
            onClick={() => run(async () => void (await api.withdrawStardust(value!)), 'Withdrawal queued. Watch for it in the game.')}
          >
            {step ?? 'Withdraw Stardust'}
          </button>
        </>
      ) : (
        <>
          <p className="hint">Paid from the contract to your wallet on Base.</p>
          <button
            type="button"
            className="primary wide"
            disabled={!!step || me.usdc.frozen || value === null || value <= 0n || value > max}
            onClick={() => run(() => withdrawUsdcFast(market, me, value!, setStep), 'Withdrawn to your wallet.')}
          >
            {step ?? 'Withdraw USDC'}
          </button>
          {me.usdc.frozen && (
            <p className="blocked">Your USDC balance here needs a manual check, so we cannot approve a withdrawal. You can still withdraw without us.</p>
          )}

          {/* A page of its own: it reads the contract directly, so it works when our server does not. */}
          <div className="escape">
            <p>
              <Link href="/withdraw">Withdraw without us</Link>: request, wait {WITHDRAW_DELAY_S / 60} minutes, complete. Use it if the button above fails.
            </p>
          </div>
        </>
      )}

      {error && <p className="error" role="alert">{error}</p>}
      {done && <p className="done" role="status">{done}</p>}
    </Dialog>
  );
}

export function Account({
  market,
  me,
  tradingOver,
  session = 'ready',
  onRetry,
}: {
  market: Market | null;
  me: Me | null | undefined;
  tradingOver: boolean;
  /** Whether the account has been read yet: while it has not, this is not the signed-out state. */
  session?: 'loading' | 'failed' | 'ready';
  onRetry?: () => void;
}) {
  const queryClient = useQueryClient();
  const entry = useEntry(me);
  const [dialog, setDialog] = useState<'deposit' | 'withdraw' | 'swap' | null>(null);
  // The checkbox shows the choice at once; `auto` holds it until the server agrees or refuses.
  const [auto, setAuto] = useState<boolean | null>(null);
  const [autoError, setAutoError] = useState<string | null>(null);

  if (!me || !market) {
    return (
      <section className="panel account" aria-label="Your balances">
        {me || session === 'ready' ? (
          <p className="muted">Sign in with the wallet you use in the game.</p>
        ) : session === 'loading' ? (
          <p className="muted">Loading your account.</p>
        ) : (
          <>
            <p className="error" role="alert">Could not load your account. Try again.</p>
            <button type="button" className="pill" onClick={onRetry}>
              Try again
            </button>
          </>
        )}
      </section>
    );
  }

  const setAutoWithdraw = async (on: boolean) => {
    setAuto(on);
    setAutoError(null);
    try {
      await api.setAutoWithdraw(on);
      await queryClient.invalidateQueries({ queryKey: ['me'] });
    } catch (err) {
      setAutoError(`That setting was not saved: ${errorText(err)}`);
    } finally {
      setAuto(null);
    }
  };

  const close = () => (setDialog(null), void queryClient.invalidateQueries());
  const canDeposit = market.status !== 'closed' && !tradingOver && me.eligible;
  const row = (label: string, value: string) => (
    <div>
      <dt>{label}</dt>
      <dd>{value}</dd>
    </div>
  );

  return (
    <section className="panel account" aria-label="Your balances">
      {!me.eligible && (
        <div className="notice">
          <p>
            <strong>This wallet cannot receive Stardust in the game yet.</strong>
            {me.eligibilityMessage ? ` The game says: “${me.eligibilityMessage}”.` : ''} Open the game with this wallet, choose a username and confirm the wallet. Then sign in
            here again.
          </p>
        </div>
      )}

      <dl className="balances">
        {row('Your Stardust', sd(me.stardust.free))}
        {BigInt(me.stardust.reserved) > 0n && row('Listed for sale', sd(me.stardust.reserved))}
        {BigInt(me.stardust.pending) > 0n && row('Bought, payment confirming', sd(me.stardust.pending))}
        {BigInt(me.stardust.sending) > 0n && row('On its way to the game', sd(me.stardust.sending))}
      </dl>

      <dl className="balances">
        {row('Your USDC in the contract', usd(BigInt(me.usdc.vault) - BigInt(me.usdc.hold)))}
        {BigInt(me.usdc.hold) > 0n && row('Held for bids and trades', usd(me.usdc.hold))}
      </dl>

      <div className="actions">
        <button type="button" className="primary" disabled={!entry.signedIn || !canDeposit} onClick={() => setDialog('deposit')}>
          Deposit
        </button>
        <button type="button" disabled={!entry.signedIn} onClick={() => setDialog('withdraw')}>
          Withdraw
        </button>
        {CHAIN_ID === BASE_CHAIN_ID && (
          <button type="button" disabled={!entry.signedIn} onClick={() => setDialog('swap')}>
            Swap to USDC
          </button>
        )}
      </div>
      {!entry.signedIn && <p className="hint">Connect the wallet this account signed in with to deposit, withdraw or swap.</p>}

      <label className="toggle">
        <input
          type="checkbox"
          checked={auto ?? me.autoWithdraw}
          disabled={!entry.signedIn || auto !== null}
          onChange={(e) => void setAutoWithdraw(e.target.checked)}
        />
        <span>Send Stardust I buy straight to my game account. Turn this off to keep it here for reselling.</span>
      </label>
      {autoError && <p className="error" role="alert">{autoError}</p>}

      {dialog === 'deposit' && <DepositDialog market={market} me={me} onClose={close} />}
      {dialog === 'withdraw' && <WithdrawDialog market={market} me={me} onClose={close} />}
      {dialog === 'swap' && <SwapDialog onClose={close} />}
    </section>
  );
}
