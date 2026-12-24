'use client';

import { BRIDGE_ENABLED } from '@/lib/wagmi';

/** What a buyer without USDC can do. Bridging is named only where it is switched on. */
export function NoUsdc() {
  return <>{BRIDGE_ENABLED ? 'No USDC? Swap or bridge another token.' : 'No USDC? Swap any Base token.'}</>;
}
