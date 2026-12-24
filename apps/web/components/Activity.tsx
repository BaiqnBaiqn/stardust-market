'use client';

import { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { api, type Me } from '@/lib/api';
import { errorText, price, sd, usd } from '@/lib/format';

const when = (iso: string) => new Date(iso).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });

const FILL_STATUS: Record<string, string> = { matched: 'Payment confirming', settled: 'Complete', reversed: 'Cancelled, nothing charged' };
const SEND_STATUS: Record<string, string> = { queued: 'On its way', sent: 'Sent', refused: 'Refused by the game, returned to your balance', stuck: 'Being checked by hand' };

export function Activity({ me }: { me: Me | null | undefined }) {
  const queryClient = useQueryClient();
  const [tab, setTab] = useState<'orders' | 'trades' | 'withdrawals'>('orders');
  const [error, setError] = useState<string | null>(null);
  const [cancelling, setCancelling] = useState<string[]>([]);
  const enabled = !!me;
  const orders = useQuery({ queryKey: ['orders'], queryFn: api.orders, refetchInterval: 5_000, enabled });
  const fills = useQuery({ queryKey: ['fills'], queryFn: api.fills, refetchInterval: 5_000, enabled });
  const withdrawals = useQuery({ queryKey: ['withdrawals'], queryFn: api.withdrawals, refetchInterval: 5_000, enabled });

  // Always present, so the page does not grow a new panel at the moment of signing in.
  if (!me) {
    return (
      <section className="panel activity" aria-label="Your orders, trades and withdrawals">
        <p className="muted">Sign in to see your orders, trades and withdrawals.</p>
      </section>
    );
  }
  const open = orders.data?.orders.filter((o) => o.status === 'open') ?? [];

  const cancel = async (id: string) => {
    setError(null);
    setCancelling((ids) => [...ids, id]);
    try {
      await api.cancelOrder(id);
    } catch (err) {
      setError(errorText(err));
    }
    await queryClient.invalidateQueries();
    setCancelling((ids) => ids.filter((x) => x !== id));
  };

  // What a list shows before it has anything to list: still loading, or the request failed.
  const waiting = (q: { isPending: boolean; isError: boolean; data: unknown; refetch: () => unknown }, what: string) =>
    q.data !== undefined ? null : q.isError ? (
      <>
        <p className="error" role="alert">Could not load your {what}.</p>
        <button type="button" className="pill" onClick={() => void q.refetch()}>
          Try again
        </button>
      </>
    ) : (
      <p className="muted">Loading.</p>
    );

  return (
    <section className="panel activity" aria-label="Your orders, trades and withdrawals">
      <div className="segmented" role="group" aria-label="Your activity">
        <button type="button" aria-pressed={tab === 'orders'} className={tab === 'orders' ? 'on' : ''} onClick={() => setTab('orders')}>
          Open orders{open.length ? ` (${open.length})` : ''}
        </button>
        <button type="button" aria-pressed={tab === 'trades'} className={tab === 'trades' ? 'on' : ''} onClick={() => setTab('trades')}>
          Trades
        </button>
        <button type="button" aria-pressed={tab === 'withdrawals'} className={tab === 'withdrawals' ? 'on' : ''} onClick={() => setTab('withdrawals')}>
          Withdrawals
        </button>
      </div>
      {error && <p className="error" role="alert">{error}</p>}

      <div className="activity-body">
        {tab === 'orders' &&
          (waiting(orders, 'orders') ??
            (open.length === 0 ? (
              <p className="muted">No open orders.</p>
            ) : (
              <div className="table-scroll">
                <table>
                  <thead>
                    <tr><th>Order</th><th className="fig">Price</th><th className="fig">Stardust left</th><th /></tr>
                  </thead>
                  <tbody>
                    {open.map((o) => {
                      const busy = cancelling.includes(o.id);
                      return (
                        <tr key={o.id}>
                          <td className={o.side}>{o.side === 'ask' ? 'Selling' : 'Buying'}</td>
                          <td className="fig">{price(o.priceMicro)}</td>
                          <td className="fig">{sd(BigInt(o.msd) - BigInt(o.filledMsd))} of {sd(o.msd)}</td>
                          <td><button type="button" className="pill cancel" disabled={busy} onClick={() => cancel(o.id)}>{busy ? 'Cancelling' : 'Cancel'}</button></td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )))}

        {tab === 'trades' &&
          (waiting(fills, 'trades') ??
            (!fills.data?.fills.length ? (
              <p className="muted">No trades yet.</p>
            ) : (
              <div className="table-scroll">
                <table>
                  <thead>
                    <tr><th>Trade</th><th className="fig">Stardust</th><th className="fig">USDC</th><th>Status</th><th className="fig">When</th></tr>
                  </thead>
                  <tbody>
                    {fills.data.fills.map((f) => (
                      <tr key={f.id}>
                        <td className={f.side === 'buy' ? 'bid' : 'ask'}>{f.side === 'buy' ? 'Bought' : 'Sold'}</td>
                        <td className="fig">{sd(f.msd)}</td>
                        <td className="fig">{usd(f.costMicro)}</td>
                        <td>{FILL_STATUS[f.status] ?? f.status}</td>
                        <td className="fig">{when(f.createdAt)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )))}

        {tab === 'withdrawals' &&
          (waiting(withdrawals, 'withdrawals') ??
            (!withdrawals.data?.withdrawals.length ? (
              <p className="muted">No Stardust withdrawals yet.</p>
            ) : (
              <div className="table-scroll">
                <table>
                  <thead>
                    <tr><th className="fig">Stardust</th><th>Status</th><th className="fig">When</th></tr>
                  </thead>
                  <tbody>
                    {withdrawals.data.withdrawals.map((w) => (
                      <tr key={w.id}>
                        <td className="fig">{sd(w.msd)}</td>
                        <td>{SEND_STATUS[w.status] ?? w.status}{w.status === 'refused' && w.error ? `: ${w.error}` : ''}</td>
                        <td className="fig">{when(w.createdAt)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )))}
      </div>
    </section>
  );
}
