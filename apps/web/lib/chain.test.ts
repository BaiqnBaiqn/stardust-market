import { afterEach, describe, expect, it, vi } from 'vitest';
import { bridgingOn, readChainId } from './chain';
import { vaultProblem } from './vault';

describe('readChainId', () => {
  it('reads the three networks the market can run on', () => {
    expect(readChainId('8453')).toBe(8453);
    expect(readChainId('84532')).toBe(84532);
    expect(readChainId('31337')).toBe(31337);
    expect(readChainId(' 84532 ')).toBe(84532);
  });
  it('is Base when nothing is set', () => {
    expect(readChainId(undefined)).toBe(8453);
    expect(readChainId('')).toBe(8453);
  });
  it('stops on anything else instead of falling back to Base', () => {
    for (const bad of ['1', '84531', '0', 'base', '8453x', '0x2105', '8453.0', '-8453']) {
      expect(() => readChainId(bad), bad).toThrow(/NEXT_PUBLIC_CHAIN_ID/);
    }
  });
});

describe('bridgingOn', () => {
  it('needs the switch set to exactly true, and the market on Base', () => {
    expect(bridgingOn('true', 8453)).toBe(true);
    expect(bridgingOn('true', 84532)).toBe(false);
    expect(bridgingOn('true', 31337)).toBe(false);
    for (const off of [undefined, '', 'false', 'TRUE', '1', 'yes']) expect(bridgingOn(off, 8453), String(off)).toBe(false);
  });
});

describe('the wallet configuration', () => {
  const load = async (env: Record<string, string>) => {
    vi.resetModules();
    for (const [k, v] of Object.entries(env)) vi.stubEnv(k, v);
    return import('./wagmi');
  };
  afterEach(() => vi.unstubAllEnvs());

  it('does not load at all with a network it does not know', async () => {
    await expect(load({ NEXT_PUBLIC_CHAIN_ID: '1' })).rejects.toThrow(/NEXT_PUBLIC_CHAIN_ID/);
    await expect(load({ NEXT_PUBLIC_CHAIN_ID: '84531' })).rejects.toThrow(/NEXT_PUBLIC_CHAIN_ID/);
  });
  it('runs the market on Base Sepolia, with the contract pinned to that network and no bridging', async () => {
    const VAULT_ADDRESS = `0x${'42'.repeat(20)}`;
    const w = await load({ NEXT_PUBLIC_CHAIN_ID: '84532', NEXT_PUBLIC_VAULT_ADDRESS: VAULT_ADDRESS, NEXT_PUBLIC_BRIDGE_ENABLED: 'true' });
    expect(w.chain.id).toBe(84532);
    expect(w.chain.testnet).toBe(true);
    expect(w.BRIDGE_ENABLED).toBe(false);
    expect(w.wagmiConfig.chains.map((c) => c.id)).toEqual([84532]);
    expect(w.VAULT.chainId).toBe(84532);
    expect(vaultProblem(w.VAULT, { vaultAddress: VAULT_ADDRESS, chainId: 84532 })).toBeNull();
    // A server on Base itself, or any other network, is refused by a site built for Base Sepolia.
    expect(vaultProblem(w.VAULT, { vaultAddress: VAULT_ADDRESS, chainId: 8453 })).toEqual(expect.any(String));
    expect(vaultProblem(w.VAULT, { vaultAddress: `0x${'43'.repeat(20)}`, chainId: 84532 })).toEqual(expect.any(String));
  });
  it('is Base, with the other networks for bridging only when that is on', async () => {
    const off = await load({ NEXT_PUBLIC_CHAIN_ID: '', NEXT_PUBLIC_BRIDGE_ENABLED: 'false' });
    expect(off.wagmiConfig.chains.map((c) => c.id)).toEqual([8453]);
    const on = await load({ NEXT_PUBLIC_CHAIN_ID: '8453', NEXT_PUBLIC_BRIDGE_ENABLED: 'true' });
    expect(on.wagmiConfig.chains.map((c) => c.id)).toEqual([8453, 1, 42161, 56]);
  });
});
