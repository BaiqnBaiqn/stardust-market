'use client';

/**
 * The multi-step flows that touch the wallet: signing in, funding the vault, signing a bid,
 * and withdrawing USDC. Each takes a `say` callback so the form can show which step is running.
 */
import { erc20Abi, parseAbi } from 'viem';
import { createSiweMessage } from 'viem/siwe';
import { getAccount, getBalance, multicall, readContract, sendTransaction, signMessage, simulateContract, signTypedData, switchChain, waitForTransactionReceipt, writeContract } from 'wagmi/actions';
import { BID_TYPES, costMicro, vaultAbi, vaultDomain, type Bid } from '@sm/core';
import { api, type Market, type Me } from './api';
import { approvalSteps } from './approve';
import { vaultFor, walletProblem, type Address } from './vault';
import { CHAIN_ID, chainId, VAULT, wagmiConfig } from './wagmi';
import type { Source } from './bridge';
import { RELAY_DEPOSITORY, relayCosts, relayDeposit, relayProblem, type RelayQuote } from './relay';
import { BASE_CHAIN_ID, BASE_USDC, isNative, KYBER_ROUTER, NATIVE_TOKEN, priceVerdict, quoteProblem, SWAP_FEE, type Quote, type SwapToken } from './swap';

type Say = (step: string) => void;

/** Matches the server's rounding slack on a bid's hold. */
const HOLD_SLACK_MICRO = 1_000n;
const IMMEDIATE_BID_LIFE_S = 30 * 60;
const RESTING_BID_LIFE_S = 24 * 3600;

async function ensureChain(): Promise<`0x${string}`> {
  const account = getAccount(wagmiConfig);
  if (!account.address) throw new Error('Connect your wallet first');
  if (account.chainId !== chainId) await switchChain(wagmiConfig, { chainId });
  return account.address;
}

/** Stops unless the wallet connected right now is `expected`. Asked again before every wallet step. */
function requireWallet(expected: string): Address {
  const problem = walletProblem(getAccount(wagmiConfig).address, expected);
  if (problem) throw new Error(`${problem}. Nothing was sent to your wallet.`);
  return getAccount(wagmiConfig).address!;
}

/** The same check, then the right network. `expected` is the signed-in address, or the one a page showed balances for. */
async function ensureWallet(expected: string): Promise<Address> {
  requireWallet(expected);
  if (getAccount(wagmiConfig).chainId !== chainId) await switchChain(wagmiConfig, { chainId });
  return requireWallet(expected);
}

/** Waits for a transaction and stops with `failure` if the chain rejected it. */
async function confirmed(hash: `0x${string}`, failure: string): Promise<void> {
  const receipt = await waitForTransactionReceipt(wagmiConfig, { hash, chainId });
  if (receipt.status !== 'success') throw new Error(failure);
}

export async function signIn(address: `0x${string}`): Promise<void> {
  requireWallet(address);
  const { nonce } = await api.nonce();
  const message = createSiweMessage({
    address,
    chainId: CHAIN_ID,
    domain: window.location.host,
    nonce,
    uri: window.location.origin,
    version: '1',
    statement: 'Sign in to Stardust Market. This does not move any funds.',
    issuedAt: new Date(),
  });
  requireWallet(address);
  const signature = await signMessage(wagmiConfig, { message });
  await api.verify(message, signature);
}

/** Deposits exactly `need` USDC into the vault and waits until the server has seen it. */
async function fundVault(vault: Address, address: Address, need: bigint, startingAvailable: bigint, say: Say): Promise<void> {
  const usdc = await readContract(wagmiConfig, { address: vault, abi: vaultAbi, functionName: 'usdc', chainId });
  if (chainId === BASE_CHAIN_ID && usdc.toLowerCase() !== BASE_USDC.toLowerCase()) {
    throw new Error('The contract does not hold USDC on Base. Nothing was sent to your wallet.');
  }
  const [balance, allowance] = await Promise.all([
    readContract(wagmiConfig, { address: usdc, abi: erc20Abi, functionName: 'balanceOf', args: [address], chainId }),
    readContract(wagmiConfig, { address: usdc, abi: erc20Abi, functionName: 'allowance', args: [address, vault], chainId }),
  ]);
  if (balance < need) throw new Error('Your wallet does not hold that much USDC on Base');

  if (allowance < need) {
    say('Approve USDC in your wallet');
    requireWallet(address);
    const hash = await writeContract(wagmiConfig, { address: usdc, abi: erc20Abi, functionName: 'approve', args: [vault, need], chainId });
    await confirmed(hash, 'The approval did not go through. No USDC was moved.');
  }
  say('Confirm the deposit in your wallet');
  requireWallet(address);
  const hash = await writeContract(wagmiConfig, { address: vault, abi: vaultAbi, functionName: 'deposit', args: [need], chainId });
  await confirmed(hash, 'The deposit did not go through. Your USDC was not moved; only the network fee was spent.');

  say('Waiting for the deposit to confirm');
  for (let i = 0; i < 45; i++) {
    await new Promise((r) => setTimeout(r, 2000));
    const me = await api.me();
    if (BigInt(me.usdc.vault) - BigInt(me.usdc.hold) >= startingAvailable + need) return;
  }
  throw new Error('The deposit is taking longer than expected. It will show in your USDC here once it confirms.');
}

/** The USDC the wallet holds, in the token the contract itself names. */
export async function readWalletUsdc(market: Market, address: Address): Promise<bigint> {
  const vault = vaultFor(VAULT, market);
  const usdc = await readContract(wagmiConfig, { address: vault, abi: vaultAbi, functionName: 'usdc', chainId });
  return readContract(wagmiConfig, { address: usdc, abi: erc20Abi, functionName: 'balanceOf', args: [address], chainId });
}

/** Moves `amount` USDC from the wallet into the contract, ahead of any order. */
export async function depositUsdc(market: Market, me: Me, amount: bigint, say: Say): Promise<void> {
  const vault = vaultFor(VAULT, market);
  const address = await ensureWallet(me.address);
  if (amount <= 0n) throw new Error('Enter an amount to deposit');
  await fundVault(vault, address, amount, BigInt(me.usdc.vault) - BigInt(me.usdc.hold), say);
}

/**
 * Places a bid for `msd` Stardust at up to `priceMicro`. Tops the vault up by exactly the
 * shortfall first, so nothing extra is left in the contract. Refuses unless the market's
 * contract is the one this site was built for and the wallet is the one signed in.
 */
export async function placeBid(market: Market, me: Me, msd: bigint, priceMicro: bigint, immediate: boolean, say: Say) {
  const vault = vaultFor(VAULT, market);
  const address = await ensureWallet(me.address);
  const needed = costMicro(msd, priceMicro) + HOLD_SLACK_MICRO;
  const available = BigInt(me.usdc.vault) - BigInt(me.usdc.hold);
  if (available < needed) await fundVault(vault, address, needed - available, available, say);

  const nonceBytes = crypto.getRandomValues(new Uint8Array(8));
  const nonce = BigInt(`0x${[...nonceBytes].map((b) => b.toString(16).padStart(2, '0')).join('')}`);
  const life = immediate ? IMMEDIATE_BID_LIFE_S : RESTING_BID_LIFE_S;
  const bid: Bid = { buyer: address, maxMsd: msd, priceMicro, expiry: BigInt(Math.floor(Date.now() / 1000) + life), nonce };

  say('Sign the order in your wallet');
  requireWallet(address);
  const sig = await signTypedData(wagmiConfig, {
    domain: vaultDomain(chainId, vault),
    types: BID_TYPES,
    primaryType: 'Bid',
    message: bid,
  });
  say('Placing the order');
  return api.placeBid(
    { buyer: bid.buyer, maxMsd: `${bid.maxMsd}`, priceMicro: `${bid.priceMicro}`, expiry: `${bid.expiry}`, nonce: `${bid.nonce}` },
    sig,
    immediate,
  );
}

/** Withdraws USDC from the vault straight away, co-signed by the market server. */
export async function withdrawUsdcFast(market: Market, me: Me, amount: bigint, say: Say): Promise<void> {
  const vault = vaultFor(VAULT, market);
  // Before the server is asked: its approval sets the amount aside for several minutes.
  const address = await ensureWallet(me.address);
  say('Preparing the withdrawal');
  const w = await api.withdrawUsdc(amount);
  say('Confirm the withdrawal in your wallet');
  requireWallet(address);
  const hash = await writeContract(wagmiConfig, {
    address: vault,
    abi: vaultAbi,
    functionName: 'withdrawWithSig',
    args: [BigInt(w.amount), BigInt(w.nonce), BigInt(w.deadline), w.sig],
    chainId,
  });
  await confirmed(hash, 'The withdrawal did not go through. Your USDC is still in the contract. Wait a few minutes and try again.');
}

/**
 * The withdrawal that needs no one's cooperation: request, wait 30 minutes, complete. These take
 * the contract address itself and never the market's answer, so they work with our server down.
 * `owner` is the wallet the page read balances for; a wallet switched since then is refused.
 */
export async function requestSlowWithdrawal(vault: Address, owner: Address, amount: bigint, say: Say): Promise<void> {
  await ensureWallet(owner);
  say('Confirm the request in your wallet');
  const hash = await writeContract(wagmiConfig, { address: vault, abi: vaultAbi, functionName: 'requestWithdraw', args: [amount], chainId });
  await confirmed(hash, 'The request did not go through. Nothing has changed; only the network fee was spent.');
}

export async function executeSlowWithdrawal(vault: Address, owner: Address, say: Say): Promise<void> {
  await ensureWallet(owner);
  say('Confirm the withdrawal in your wallet');
  const hash = await writeContract(wagmiConfig, { address: vault, abi: vaultAbi, functionName: 'executeWithdraw', chainId });
  await confirmed(hash, 'The withdrawal did not go through. Your USDC is still in the contract.');
}

/** A wallet's balance and pending request, read from the contract itself and not from our server. */
export async function readVaultAccount(vault: Address, address: Address): Promise<{ balanceMicro: bigint; pending: { amount: bigint; readyAt: bigint } }> {
  const [balanceMicro, [amount, readyAt]] = await Promise.all([
    readContract(wagmiConfig, { address: vault, abi: vaultAbi, functionName: 'balances', args: [address], chainId }),
    readContract(wagmiConfig, { address: vault, abi: vaultAbi, functionName: 'pendingWithdrawal', args: [address], chainId }),
  ]);
  return { balanceMicro, pending: { amount, readyAt } };
}

/** How much of a token the wallet holds on Base. */
export async function readTokenBalance(token: SwapToken, address: `0x${string}`): Promise<bigint> {
  if (isNative(token.address)) return (await getBalance(wagmiConfig, { address })).value;
  return readContract(wagmiConfig, { address: token.address as `0x${string}`, abi: erc20Abi, functionName: 'balanceOf', args: [address] });
}

/**
 * What the wallet holds of every verified token on the list, keyed by lower-case address.
 * One batched read; a token whose read fails is left out rather than failing the lot.
 */
export async function readHoldings(tokens: SwapToken[], address: `0x${string}`): Promise<Map<string, bigint>> {
  const erc20s = tokens.filter((t) => t.verificationStatus === 'verified' && !isNative(t.address));
  const [native, results] = await Promise.all([
    getBalance(wagmiConfig, { address, chainId }),
    multicall(wagmiConfig, {
      chainId,
      batchSize: 16_384,
      contracts: erc20s.map((t) => ({ address: t.address as `0x${string}`, abi: erc20Abi, functionName: 'balanceOf' as const, args: [address] as const })),
    }),
  ]);
  const held = new Map<string, bigint>([[NATIVE_TOKEN, native.value]]);
  results.forEach((r, i) => {
    if (r.status === 'success' && typeof r.result === 'bigint') held.set(erc20s[i]!.address.toLowerCase(), r.result);
  });
  return held;
}

/** `approve` read without a return value, since some tokens (USDT on Ethereum) give none. */
const APPROVE_ONLY = parseAbi(['function approve(address spender, uint256 amount)']);

/**
 * Makes sure `spender` may take exactly `amount` of a token, asking the wallet only if it may
 * not already. A token that refuses to change a smaller allowance (USDT on Ethereum) has it
 * cleared first; whether it refuses is found by trying the change without sending it.
 */
async function approveExactly(token: SwapToken, spender: `0x${string}`, owner: `0x${string}`, amount: bigint, on: { chainId?: typeof chainId }, say: Say): Promise<void> {
  const address = token.address as `0x${string}`;
  const allowance = await readContract(wagmiConfig, { address, abi: erc20Abi, functionName: 'allowance', args: [owner, spender], ...on });
  let refused = false;
  if (allowance > 0n && allowance < amount) {
    try {
      await simulateContract(wagmiConfig, { address, abi: APPROVE_ONLY, functionName: 'approve', args: [spender, amount], account: owner, ...on });
    } catch {
      refused = true;
    }
  }
  for (const value of approvalSteps(allowance, amount, refused)) {
    say(value === 0n ? `Clear the old ${token.symbol} approval in your wallet` : `Approve ${token.symbol} in your wallet`);
    const hash = await writeContract(wagmiConfig, { address, abi: erc20Abi, functionName: 'approve', args: [spender, value], ...on });
    const receipt = await waitForTransactionReceipt(wagmiConfig, { hash, ...on });
    if (receipt.status !== 'success') throw new Error('The approval did not go through');
  }
}

/**
 * Carries out a quoted swap into USDC. The quote is checked again here, against the wallet that
 * is actually connected, and a token approval is for exactly the amount being swapped. A price
 * that could not be checked needs the user's explicit say-so.
 */
export async function swapToUsdc(quote: Quote, token: SwapToken, amount: bigint, acceptUncheckedPrice: boolean, say: Say): Promise<void> {
  const address = await ensureChain();
  const problem = quoteProblem(quote, token, amount, address, SWAP_FEE);
  if (problem) throw new Error(`${problem}. Nothing was sent to your wallet.`);
  const verdict = priceVerdict(quote, token, amount);
  if (verdict === 'refuse') throw new Error('This swap pays too far below the listed price. Nothing was sent to your wallet.');
  if (verdict === 'unknown' && !acceptUncheckedPrice) throw new Error('The price of this token could not be checked. Nothing was sent to your wallet.');

  const balance = await readTokenBalance(token, address);
  if (balance < amount) throw new Error(`Your wallet does not hold that much ${token.symbol} on Base`);

  if (!isNative(token.address)) await approveExactly(token, KYBER_ROUTER as `0x${string}`, address, amount, {}, say);

  say('Confirm the swap in your wallet');
  const hash = await sendTransaction(wagmiConfig, {
    to: KYBER_ROUTER as `0x${string}`,
    data: quote.data as `0x${string}`,
    value: BigInt(quote.transactionValue),
    chainId,
  });
  say('Waiting for the swap to confirm');
  const receipt = await waitForTransactionReceipt(wagmiConfig, { hash });
  if (receipt.status !== 'success') throw new Error('The swap did not go through. Your tokens were not spent; only the network fee was.');
}

/** The configured chain ids are typed from the market's own chain, so a source network's id is cast. */
const onNetwork = (source: Source) => ({ chainId: source.id as unknown as typeof chainId });

/** How much of a token the wallet holds on the network a bridge starts from. */
export async function readSourceBalance(source: Source, token: SwapToken, address: `0x${string}`): Promise<bigint> {
  const on = onNetwork(source);
  if (isNative(token.address)) return (await getBalance(wagmiConfig, { address, ...on })).value;
  return readContract(wagmiConfig, { address: token.address as `0x${string}`, abi: erc20Abi, functionName: 'balanceOf', args: [address], ...on });
}

/**
 * Starts a quoted bridge into USDC on Base and returns the hash of the deposit on the source
 * network. The quote is checked again here against the connected wallet, and a token approval
 * is for exactly the amount being bridged, to Relay's depository and nothing else.
 */
export async function bridgeToUsdc(quote: RelayQuote, source: Source, token: SwapToken, amount: bigint, acceptUncheckedPrice: boolean, say: Say): Promise<`0x${string}`> {
  const account = getAccount(wagmiConfig);
  const address = account.address;
  if (!address) throw new Error('Connect your wallet first');
  const problem = relayProblem(quote, source, token, amount, address, SWAP_FEE, Date.now());
  if (problem) throw new Error(`${problem}. Nothing was sent to your wallet.`);
  // Held against the least the order pays, since that is all the order promises.
  const verdict = priceVerdict({ amountOut: relayCosts(quote).minimum.toString() }, token, amount);
  if (verdict === 'refuse') throw new Error('This bridge pays too far below the listed price. Nothing was sent to your wallet.');
  if (verdict === 'unknown' && !acceptUncheckedPrice) throw new Error('The price of this token could not be checked. Nothing was sent to your wallet.');

  const on = onNetwork(source);
  if (account.chainId !== source.id) {
    say(`Switch to ${source.label} in your wallet`);
    await switchChain(wagmiConfig, on);
  }
  const balance = await readSourceBalance(source, token, address);
  if (balance < amount) throw new Error(`Your wallet does not hold that much ${token.symbol} on ${source.label}`);

  if (!isNative(token.address)) await approveExactly(token, RELAY_DEPOSITORY as `0x${string}`, address, amount, on, say);

  say('Confirm the bridge in your wallet');
  const deposit = relayDeposit(quote);
  const hash = await sendTransaction(wagmiConfig, { to: RELAY_DEPOSITORY as `0x${string}`, data: deposit.data, value: deposit.value, ...on });
  say(`Waiting for it to confirm on ${source.label}`);
  const receipt = await waitForTransactionReceipt(wagmiConfig, { hash, ...on });
  if (receipt.status !== 'success') throw new Error('The bridge did not start. Your tokens were not sent; only the network fee was spent.');
  return hash;
}
