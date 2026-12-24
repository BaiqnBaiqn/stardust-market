import { randomBytes } from 'node:crypto';
import { privateKeyToAccount, type PrivateKeyAccount } from 'viem/accounts';
import { BID_TYPES, vaultDomain, type Bid } from '@sm/core';

export const TEST_CHAIN_ID = 31337;
export const TEST_VAULT = '0x1111111111111111111111111111111111111111' as const;

export const alice = privateKeyToAccount(`0x${'a1'.repeat(32)}`);
export const bob = privateKeyToAccount(`0x${'b2'.repeat(32)}`);
export const carol = privateKeyToAccount(`0x${'c3'.repeat(32)}`);
export const addr = (a: PrivateKeyAccount) => a.address.toLowerCase();

export async function signedBid(
  account: PrivateKeyAccount,
  maxMsd: bigint,
  priceMicro: bigint,
  now: Date,
  opts: { expiresInS?: number; chainId?: number; vault?: `0x${string}` } = {},
): Promise<{ bid: Bid; sig: `0x${string}` }> {
  const bid: Bid = {
    buyer: account.address,
    maxMsd,
    priceMicro,
    expiry: BigInt(Math.floor(now.getTime() / 1000) + (opts.expiresInS ?? 86_400)),
    nonce: BigInt(`0x${randomBytes(8).toString('hex')}`),
  };
  const sig = await account.signTypedData({
    domain: vaultDomain(opts.chainId ?? TEST_CHAIN_ID, opts.vault ?? TEST_VAULT),
    types: BID_TYPES,
    primaryType: 'Bid',
    message: bid,
  });
  return { bid, sig };
}
