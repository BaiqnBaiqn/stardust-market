'use client';

import Link from 'next/link';
import { useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { useAccount, useConnect, useDisconnect } from 'wagmi';
import { api, type Me } from '@/lib/api';
import { signIn } from '@/lib/actions';
import { errorText, shortAddress } from '@/lib/format';

/**
 * The one step that stands between a visitor and trading: connect a wallet, then sign in with
 * it. The header and the trade form both offer it, so it lives here once.
 */
export function useEntry(me: Me | null | undefined) {
  const { address, isConnected } = useAccount();
  const { connect, connectors, isPending, error: connectError } = useConnect();
  const queryClient = useQueryClient();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const signedIn = !!me && !!address && me.address === address.toLowerCase();
  const wrongWallet = !!me && !!address && me.address !== address.toLowerCase();

  const doSignIn = async () => {
    if (!address) return;
    setBusy(true);
    setError(null);
    try {
      if (wrongWallet) await api.logout();
      await signIn(address);
      await queryClient.invalidateQueries();
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  };

  const label = !isConnected
    ? connectors.length === 0 ? 'No wallet found' : isPending ? 'Connecting' : 'Connect wallet'
    : busy ? 'Check your wallet' : wrongWallet ? `Switch to ${shortAddress(address!)}` : 'Sign in';
  const disabled = !isConnected ? isPending || connectors.length === 0 : busy;
  const act = () => (isConnected ? void doSignIn() : connect({ connector: connectors[0]! }));
  // A failed connection is said out loud, and a missing wallet comes with what to do about it.
  const noWallet = connectors.length === 0 || (connectError as { name?: string } | null)?.name === 'ProviderNotFoundError';
  const connectProblem = isConnected
    ? null
    : noWallet
      ? 'No wallet found. Install a browser wallet, or open this page in your wallet app’s browser.'
      : connectError
        ? errorText(connectError)
        : null;
  return { signedIn, label, disabled, act, error: error ?? connectProblem };
}

export function Header({ me }: { me: Me | null | undefined }) {
  const { disconnect } = useDisconnect();
  const queryClient = useQueryClient();
  const entry = useEntry(me);

  const signOut = async () => {
    await api.logout().catch(() => {});
    disconnect();
    await queryClient.invalidateQueries();
  };

  return (
    <header className="masthead">
      <div>
        <p className="wordmark">Stardust Market</p>
        <p className="disclaimer">Independent. Not affiliated with or endorsed by Onchain Heroes.</p>
      </div>
      <div className="wallet">
        <Link href="/how-it-works" className="button">
          How it works
        </Link>
        {!entry.signedIn && (
          <button type="button" className="primary" disabled={entry.disabled} onClick={entry.act}>
            {entry.label}
          </button>
        )}
        {entry.signedIn && (
          <>
            <span className="who">{me!.label ?? shortAddress(me!.address)}</span>
            <button type="button" className="quiet" onClick={signOut}>
              Sign out
            </button>
          </>
        )}
        {entry.error && <p className="error" role="alert">{entry.error}</p>}
      </div>
    </header>
  );
}
