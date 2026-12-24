import { describe, expect, it } from 'vitest';
import { ownVault, readVaultSetting, slowWithdrawalState, vaultFor, vaultProblem, walletProblem, type VaultConfig } from './vault';

const OURS = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';
const THEIRS = '0x2222222222222222222222222222222222222222';
const live: VaultConfig = { setting: OURS, chainId: 8453, production: true };
const local: VaultConfig = { setting: null, chainId: 8453, production: false };
const market = (vaultAddress: string, chainId = 8453) => ({ vaultAddress, chainId });

describe('the contract address setting', () => {
  it('is unset when empty or missing', () => {
    expect(readVaultSetting(undefined)).toBe(null);
    expect(readVaultSetting('')).toBe(null);
    expect(readVaultSetting('  ')).toBe(null);
  });
  it('reads an address, whatever its capitals', () => {
    expect(readVaultSetting(OURS)).toBe(OURS);
    expect(readVaultSetting(` ${OURS.toLowerCase()} `)).toBe(OURS.toLowerCase());
  });
  it('is invalid when it is not an address, or is the zero address', () => {
    expect(readVaultSetting('0x1234')).toBe('invalid');
    expect(readVaultSetting('vault')).toBe('invalid');
    expect(readVaultSetting(`0x${'0'.repeat(40)}`)).toBe('invalid');
  });
});

describe('whether the market’s contract is ours', () => {
  it('accepts the configured contract on the configured network', () => {
    expect(vaultProblem(live, market(OURS))).toBe(null);
    expect(vaultProblem(live, market(OURS.toLowerCase()))).toBe(null);
    expect(vaultFor(live, market(OURS.toLowerCase()))).toBe(OURS);
  });
  it('refuses a different contract', () => {
    expect(vaultProblem(live, market(THEIRS))).toMatch(/different contract/);
    expect(() => vaultFor(live, market(THEIRS))).toThrow(/different contract/);
  });
  it('refuses a different network, even with the right contract', () => {
    expect(vaultProblem(live, market(OURS, 1))).toMatch(/different network/);
    expect(() => vaultFor(live, market(OURS, 1))).toThrow(/different network/);
  });
  it('refuses in production when the setting is missing', () => {
    const unset: VaultConfig = { ...live, setting: null };
    expect(vaultProblem(unset, market(THEIRS))).toMatch(/no contract address/);
    expect(() => vaultFor(unset, market(THEIRS))).toThrow();
  });
  it('refuses an invalid setting everywhere', () => {
    expect(vaultProblem({ ...live, setting: 'invalid' }, market(OURS))).toMatch(/not a valid address/);
    expect(vaultProblem({ ...local, setting: 'invalid' }, market(OURS))).toMatch(/not a valid address/);
  });
  it('uses the market’s contract in development when nothing is set', () => {
    expect(vaultProblem(local, market(THEIRS))).toBe(null);
    expect(vaultFor(local, market(THEIRS))).toBe(THEIRS);
  });
  it('still checks the network in development', () => {
    expect(vaultProblem(local, market(THEIRS, 1))).toMatch(/different network/);
  });
  it('enforces the setting in development once it is present', () => {
    expect(vaultProblem({ ...local, setting: OURS }, market(THEIRS))).toMatch(/different contract/);
  });
  it('never returns the market’s address when ours is set', () => {
    expect(vaultFor(live, market(OURS.toUpperCase().replace('0X', '0x')))).toBe(OURS);
  });
});

describe('the contract this site can use with no market at all', () => {
  it('is the configured one', () => {
    expect(ownVault(live)).toBe(OURS);
  });
  it('is nothing when unset or invalid, in any mode', () => {
    expect(ownVault(local)).toBe(null);
    expect(ownVault({ ...live, setting: null })).toBe(null);
    expect(ownVault({ ...live, setting: 'invalid' })).toBe(null);
  });
});

describe('whether the connected wallet is the expected one', () => {
  const A = '0xAbCdEf0000000000000000000000000000000001';
  const B = '0xabcdef0000000000000000000000000000000002';
  it('accepts the same address in any capitals', () => {
    expect(walletProblem(A, A.toLowerCase())).toBe(null);
    expect(walletProblem(A.toLowerCase(), A)).toBe(null);
  });
  it('refuses when no wallet is connected', () => {
    expect(walletProblem(undefined, A)).toMatch(/Connect your wallet/);
  });
  it('refuses a different address and names the expected one', () => {
    const problem = walletProblem(B, A.toLowerCase());
    expect(problem).toMatch(/different account/);
    expect(problem).toContain('0xabcd');
    expect(problem).toContain('0001');
  });
  it('refuses when there is nothing to compare with', () => {
    expect(walletProblem(A, '')).not.toBe(null);
  });
});

describe('where a withdrawal without us stands', () => {
  const now = 1_000_000;
  it('has no request when the amount is zero', () => {
    expect(slowWithdrawalState({ amount: 0n, readyAt: 0n }, 5_000_000n, now)).toEqual({ kind: 'none' });
  });
  it('waits until the ready time', () => {
    expect(slowWithdrawalState({ amount: 3_000_000n, readyAt: BigInt(now + 90) }, 5_000_000n, now)).toEqual({ kind: 'waiting', paysMicro: 3_000_000n, secondsLeft: 90 });
  });
  it('is ready at the ready time', () => {
    expect(slowWithdrawalState({ amount: 3_000_000n, readyAt: BigInt(now) }, 5_000_000n, now)).toEqual({ kind: 'ready', paysMicro: 3_000_000n });
  });
  it('pays no more than the balance left in the contract', () => {
    expect(slowWithdrawalState({ amount: 3_000_000n, readyAt: BigInt(now - 1) }, 1_250_000n, now)).toEqual({ kind: 'ready', paysMicro: 1_250_000n });
  });
});
