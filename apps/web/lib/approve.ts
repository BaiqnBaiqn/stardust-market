/**
 * The approvals to ask a wallet for, in order, so that a spender may take exactly `amount`.
 * Pure, so it can be tested.
 *
 * Some tokens refuse to change an allowance that is not zero; USDT on Ethereum is the known one.
 * For those the old allowance is cleared first. Others (BNB on Ethereum) refuse an approval of
 * zero, so clearing is done only when the token has been seen to refuse the direct change.
 */
export function approvalSteps(allowance: bigint, amount: bigint, directChangeRefused: boolean): bigint[] {
  if (allowance >= amount) return [];
  return allowance > 0n && directChangeRefused ? [0n, amount] : [amount];
}
