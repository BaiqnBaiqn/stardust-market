/** Typed access to the market server. Amounts are decimal strings of msd or USDC micro-units. */

export class ApiError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

async function call<T>(method: string, path: string, body?: unknown): Promise<T> {
  const res = await fetch(`/api${path}`, {
    method,
    credentials: 'same-origin',
    headers: body === undefined ? undefined : { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const json = await res.json().catch(() => null);
  if (!res.ok) {
    throw new ApiError(res.status, json?.error?.code ?? 'ERROR', json?.error?.message ?? `Request failed (${res.status})`);
  }
  return json as T;
}

export interface Market {
  status: 'open' | 'halted' | 'closed';
  asks: [string, string][];
  bids: [string, string][];
  finalAt: string | null;
  tradingStopsAt: string | null;
  converterMsdPerCapsule: string | null;
  hubAddress: `0x${string}`;
  vaultAddress: `0x${string}`;
  chainId: number;
  feeBps: string;
  /** Whether the server is keeping up with Base, and if not whether a request limit is why. */
  chain?: 'ok' | 'limited' | 'behind';
}

export interface Me {
  address: string;
  eligible: boolean;
  label: string | null;
  eligibilityMessage: string | null;
  autoWithdraw: boolean;
  stardust: { free: string; reserved: string; pending: string; sending: string };
  usdc: { vault: string; hold: string; withdrawPending: boolean; frozen: boolean };
}

export interface OrderRow { id: string; side: 'bid' | 'ask'; status: string; msd: string; filledMsd: string; priceMicro: string; ioc: boolean; createdAt: string }
export interface FillRow { id: string; side: 'buy' | 'sell'; msd: string; priceMicro: string; costMicro: string; status: string; txHash: string | null; createdAt: string }
export interface DepositRow { id: string; requestedMsd: string; tagMsd: string; status: string; expiresAt: string }
export interface WithdrawalRow { id: string; msd: string; kind: string; status: string; error: string | null; createdAt: string }
export interface DepositIntent { id: string; tagMsd: string; hubAddress: string; expiresAt: string }
export interface BidPayload { buyer: string; maxMsd: string; priceMicro: string; expiry: string; nonce: string }

export const api = {
  market: () => call<Market>('GET', '/market'),
  nonce: () => call<{ nonce: string }>('GET', '/auth/nonce'),
  verify: (message: string, signature: string) => call<{ address: string }>('POST', '/auth/verify', { message, signature }),
  logout: () => call<{ ok: true }>('POST', '/auth/logout', {}),
  me: () => call<Me>('GET', '/me'),
  setAutoWithdraw: (autoWithdraw: boolean) => call<{ autoWithdraw: boolean }>('PATCH', '/me', { autoWithdraw }),
  orders: () => call<{ orders: OrderRow[] }>('GET', '/orders'),
  fills: () => call<{ fills: FillRow[] }>('GET', '/fills'),
  deposits: () => call<{ deposits: DepositRow[] }>('GET', '/deposits'),
  withdrawals: () => call<{ withdrawals: WithdrawalRow[] }>('GET', '/withdrawals'),
  createDeposit: (msd: bigint) => call<DepositIntent>('POST', '/deposits', { msd: msd.toString() }),
  withdrawStardust: (msd: bigint) => call<{ sendId: string }>('POST', '/withdrawals/stardust', { msd: msd.toString() }),
  withdrawUsdc: (amount: bigint) =>
    call<{ amount: string; nonce: string; deadline: string; sig: `0x${string}` }>('POST', '/withdrawals/usdc', { amount: amount.toString() }),
  placeAsk: (msd: bigint, priceMicro: bigint, ioc: boolean) =>
    call<{ orderId: string; fills: { msd: string; priceMicro: string }[] }>('POST', '/orders', {
      side: 'ask', msd: msd.toString(), priceMicro: priceMicro.toString(), ioc,
    }),
  placeBid: (bid: BidPayload, sig: string, ioc: boolean) =>
    call<{ orderId: string; fills: { msd: string; priceMicro: string }[] }>('POST', '/orders', { side: 'bid', bid, sig, ioc }),
  cancelOrder: (id: string) => call<{ ok: true }>('DELETE', `/orders/${id}`),
};
