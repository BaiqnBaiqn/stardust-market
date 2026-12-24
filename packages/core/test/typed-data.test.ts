import { describe, expect, it } from 'vitest';
import { privateKeyToAccount } from 'viem/accounts';
import { recoverTypedDataAddress } from 'viem';
import fixture from './fixtures/bid-digest.json';
import { BID_TYPES, hashBid, vaultDomain, WITHDRAW_TYPES, type Bid } from '../src/index';

const bid: Bid = {
  buyer: fixture.bid.buyer as `0x${string}`,
  maxMsd: BigInt(fixture.bid.maxMsd),
  priceMicro: BigInt(fixture.bid.priceMicro),
  expiry: BigInt(fixture.bid.expiry),
  nonce: BigInt(fixture.bid.nonce),
};
const domain = vaultDomain(fixture.chainId, fixture.vault as `0x${string}`);

describe('typed data', () => {
  it('hashes a bid to the same digest the contract computes', () => {
    expect(hashBid(domain, bid)).toBe(fixture.digest);
  });

  it('changes the digest when any term changes', () => {
    expect(hashBid(domain, { ...bid, priceMicro: bid.priceMicro + 100n })).not.toBe(fixture.digest);
    expect(hashBid(vaultDomain(1, fixture.vault as `0x${string}`), bid)).not.toBe(fixture.digest);
  });

  it('produces signatures that recover to the signer', async () => {
    const account = privateKeyToAccount(`0x${'11'.repeat(32)}`);
    const message = { ...bid, buyer: account.address };
    const signature = await account.signTypedData({ domain, types: BID_TYPES, primaryType: 'Bid', message });
    const recovered = await recoverTypedDataAddress({ domain, types: BID_TYPES, primaryType: 'Bid', message, signature });
    expect(recovered).toBe(account.address);
  });

  it('declares the withdrawal type the contract expects', () => {
    expect(WITHDRAW_TYPES.Withdraw.map((f) => `${f.type} ${f.name}`)).toEqual([
      'address user',
      'uint256 amount',
      'uint256 nonce',
      'uint256 deadline',
    ]);
  });
});
