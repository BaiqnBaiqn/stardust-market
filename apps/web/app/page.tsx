'use client';

import Link from 'next/link';
import { Account } from '@/components/Account';
import { Activity } from '@/components/Activity';
import { Header } from '@/components/Header';
import { OrderBook } from '@/components/OrderBook';
import { OrderForm } from '@/components/OrderForm';
import { RiskNotice } from '@/components/RiskNotice';
import { Verify } from '@/components/Verify';
import { TimeBand } from '@/components/TimeBand';
import { useMarket, useMe, useNow } from '@/lib/hooks';
import { vaultProblem } from '@/lib/vault';
import { VAULT } from '@/lib/wagmi';

export default function Page() {
  const { market, error } = useMarket();
  const me = useMe();
  const now = useNow();
  const tradingOver = !!market?.tradingStopsAt && now.getTime() >= new Date(market.tradingStopsAt).getTime();
  // The contract is fixed when the site is built. A market that names another one is not trusted.
  const wrongVault = market ? vaultProblem(VAULT, market) : null;

  return (
    <div className="page">
      <Header me={me.data} />
      <TimeBand market={market} />
      <RiskNotice />
      <h1 className="visually-hidden">Stardust Market: buy and sell Stardust for USDC</h1>
      {error && !market && (
        <p className="error banner" role="alert">
          Cannot reach the market: {error}. You can still <Link href="/withdraw">withdraw USDC without us</Link>.
        </p>
      )}
      {error && market && (
        <p className="error banner stale" role="alert">
          Cannot reach the market. Prices may be out of date. You can still <Link href="/withdraw">withdraw USDC without us</Link>.
        </p>
      )}
      {wrongVault && (
        <p className="error banner" role="alert">
          {wrongVault}. Buying and withdrawing USDC here are off until this is fixed.
        </p>
      )}
      {market?.status === 'halted' && (
        <p className="blocked banner" role="status">
          Trading is paused while we check something. Your balances are unaffected and withdrawals still work.
        </p>
      )}
      {market && market.status !== 'closed' && (market.chain === 'limited' || market.chain === 'behind') && (
        <p className="blocked banner" role="status">
          {market.chain === 'limited' ? 'We have hit our request limit on Base.' : 'Our connection to Base is behind.'} USDC deposits, buys and withdrawals are slow until it
          clears. Your balances are unaffected. You can still <Link href="/withdraw">withdraw USDC without us</Link>.
        </p>
      )}
      <main className="grid">
        <OrderBook market={market} />
        <OrderForm market={market} me={me.data} tradingOver={tradingOver} />
        <Account
          market={market}
          me={me.data}
          tradingOver={tradingOver}
          session={me.data ? 'ready' : me.isPending ? 'loading' : me.isError ? 'failed' : 'ready'}
          onRetry={() => void me.refetch()}
        />
        <Activity me={me.data} />
      </main>
      <Verify />
      <footer className="foot">
        <p>
          Fees: 0.5% of the Stardust from the buyer and 0.5% of the USDC from the seller. Sellers are paid straight to their wallet on Base.
        </p>
      </footer>
    </div>
  );
}
