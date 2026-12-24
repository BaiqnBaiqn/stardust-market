'use client';

import { useEffect, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { api, ApiError, type Market, type Me } from './api';

/** The public market, pushed over server-sent events with polling as a fallback. */
export function useMarket(): { market: Market | null; error: string | null } {
  const [market, setMarket] = useState<Market | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let closed = false;
    const load = () =>
      api.market().then(
        (m) => !closed && (setMarket(m), setError(null)),
        (e) => !closed && setError(e instanceof Error ? e.message : 'Could not reach the market'),
      );
    load();
    const poll = setInterval(load, 10_000);
    const source = new EventSource('/api/stream');
    source.addEventListener('market', (ev) => {
      if (closed) return;
      setMarket(JSON.parse((ev as MessageEvent).data));
      setError(null);
    });
    return () => {
      closed = true;
      clearInterval(poll);
      source.close();
    };
  }, []);

  return { market, error };
}

/** The signed-in account, or null when there is no session. */
export function useMe() {
  return useQuery<Me | null>({
    queryKey: ['me'],
    queryFn: () =>
      api.me().catch((e) => {
        if (e instanceof ApiError && e.status === 401) return null;
        throw e;
      }),
    refetchInterval: 5_000,
  });
}

/** Re-renders once a second for countdowns. */
export function useNow(): Date {
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    const t = setInterval(() => setNow(new Date()), 1000);
    return () => clearInterval(t);
  }, []);
  return now;
}
