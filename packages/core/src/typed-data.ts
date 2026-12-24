import { hashTypedData, type TypedDataDomain } from 'viem';

/** A buyer's signed order, exactly as StardustVault.Bid. */
export interface Bid {
  buyer: `0x${string}`;
  maxMsd: bigint;
  /** USDC micro-units per 1 Stardust (1,000 msd). */
  priceMicro: bigint;
  /** Unix seconds. */
  expiry: bigint;
  nonce: bigint;
}

export function vaultDomain(chainId: number, vault: `0x${string}`): TypedDataDomain {
  return { name: 'StardustVault', version: '1', chainId, verifyingContract: vault };
}

export const BID_TYPES = {
  Bid: [
    { name: 'buyer', type: 'address' },
    { name: 'maxMsd', type: 'uint256' },
    { name: 'priceMicro', type: 'uint256' },
    { name: 'expiry', type: 'uint256' },
    { name: 'nonce', type: 'uint256' },
  ],
} as const;

export const WITHDRAW_TYPES = {
  Withdraw: [
    { name: 'user', type: 'address' },
    { name: 'amount', type: 'uint256' },
    { name: 'nonce', type: 'uint256' },
    { name: 'deadline', type: 'uint256' },
  ],
} as const;

/** The EIP-712 digest the vault verifies in settle(). */
export function hashBid(domain: TypedDataDomain, bid: Bid): `0x${string}` {
  return hashTypedData({ domain, types: BID_TYPES, primaryType: 'Bid', message: bid });
}
