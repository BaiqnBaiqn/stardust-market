/**
 * Which contract this site may touch, and which wallet may act. Pure, so it can be tested.
 *
 * The contract address is fixed when the site is built. The market server also reports one, but
 * a wrong answer from it (or from anything between it and the browser) must never be what a
 * wallet approves or deposits to, so the two are compared and a difference stops everything.
 */
import { isAddress, zeroAddress } from 'viem';

export type Address = `0x${string}`;

export interface VaultConfig {
  /** NEXT_PUBLIC_VAULT_ADDRESS as read: an address, nothing, or something that is not an address. */
  setting: Address | null | 'invalid';
  /** The network the wallet is asked to use. */
  chainId: number;
  /** A production build must have the setting. Development may run without one. */
  production: boolean;
}

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

export function readVaultSetting(text: string | undefined): VaultConfig['setting'] {
  const value = text?.trim();
  if (!value) return null;
  if (!isAddress(value, { strict: false }) || same(value, zeroAddress)) return 'invalid';
  return value as Address;
}

/** Why the market's contract cannot be used, or null when it is ours. Ends without a full stop. */
export function vaultProblem(config: VaultConfig, market: { vaultAddress: string; chainId: number }): string | null {
  if (config.setting === 'invalid') return 'This site’s contract address setting is not a valid address';
  if (config.setting === null && config.production) return 'This site has no contract address set';
  if (market.chainId !== config.chainId) return 'The market reports a different network from the one this site was built for';
  if (config.setting !== null && !same(market.vaultAddress, config.setting)) {
    return 'The market reports a different contract from the one this site was built for';
  }
  return null;
}

/**
 * The contract to use alongside the market. Ours whenever it is set; the market's only in
 * development with nothing set, which is what the sample API needs.
 */
export function vaultFor(config: VaultConfig, market: { vaultAddress: string; chainId: number }): Address {
  const problem = vaultProblem(config, market);
  if (problem) throw new Error(`${problem}. Nothing was sent to your wallet.`);
  return config.setting === null ? (market.vaultAddress as Address) : (config.setting as Address);
}

/** The contract this site can use without asking the market anything, if it has one. */
export function ownVault(config: VaultConfig): Address | null {
  return config.setting === null || config.setting === 'invalid' ? null : config.setting;
}

const short = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;

/** Why the connected wallet may not act for `expected`, or null when it is that wallet. */
export function walletProblem(connected: string | undefined, expected: string): string | null {
  if (!connected) return 'Connect your wallet first';
  if (!expected) return 'Sign in first';
  if (!same(connected, expected)) return `Your wallet is on a different account. Switch it back to ${short(expected)}, or sign in again`;
  return null;
}

export type SlowWithdrawal =
  | { kind: 'none' }
  | { kind: 'waiting'; paysMicro: bigint; secondsLeft: number }
  | { kind: 'ready'; paysMicro: bigint };

/** A request as the contract holds it. It pays the lesser of the request and the balance. */
export function slowWithdrawalState(pending: { amount: bigint; readyAt: bigint }, balanceMicro: bigint, nowS: number): SlowWithdrawal {
  if (pending.amount === 0n) return { kind: 'none' };
  const paysMicro = pending.amount < balanceMicro ? pending.amount : balanceMicro;
  const secondsLeft = Number(pending.readyAt) - nowS;
  return secondsLeft > 0 ? { kind: 'waiting', paysMicro, secondsLeft } : { kind: 'ready', paysMicro };
}
