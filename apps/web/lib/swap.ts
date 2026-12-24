/**
 * Swapping a token on Base into USDC on Base, routed by KyberSwap through exchanges there.
 * This file is the pure part: building the request and checking that what comes back is
 * the swap we asked for, before anything is put in front of the wallet.
 */
import { decodeFunctionData, formatUnits, isAddress, parseAbi, parseUnits } from 'viem';

/** Where the list of tokens and their listed prices comes from. It takes no part in the swap. */
export const TOKEN_LIST_API = 'https://li.quest/v1';
export const KYBER_API = 'https://aggregator-api.kyberswap.com/base/api/v1';
export const BASE_CHAIN_ID = 8453;
export const BASE_USDC = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';
/** KyberSwap's router on Base. The swap is sent to it, and ERC-20 spending is approved to it. */
export const KYBER_ROUTER = '0x6131B5fae19EA4f9D964eAc0408E4408b66337b5';
/** How the token list writes ETH, and how KyberSwap does. */
export const NATIVE_TOKEN = '0x0000000000000000000000000000000000000000';
export const KYBER_NATIVE = '0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE';
export const SLIPPAGE_BPS = 50;
/** The guaranteed minimum may sit this far under the estimate: the slippage asked for, plus rounding. */
const MIN_OUT_FLOOR_BPS = 9_945n;
/** The most this site may ever be configured to charge on a swap: 1%. */
export const MAX_FEE_BPS = 100;

const DESC = '(address srcToken, address dstToken, address[] srcReceivers, uint256[] srcAmounts, address[] feeReceivers, uint256[] feeAmounts, address dstReceiver, uint256 amount, uint256 minReturnAmount, uint256 flags, bytes permit)';
/**
 * The router's two swap entry points. Both take from the caller at most `amount` of `srcToken`,
 * pay `dstReceiver`, and revert unless it ends up with `minReturnAmount` of `dstToken`, which is
 * what lets the transaction itself be checked. Its third one, swapGeneric, is deliberately absent.
 */
export const KYBER_SWAP_ABI = parseAbi([
  `function swap((address callTarget, address approveTarget, bytes targetData, ${DESC} desc, bytes clientData) execution) payable`,
  `function swapSimpleMode(address caller, ${DESC} desc, bytes executorData, bytes clientData)`,
]);
/**
 * The router's option flags. It is not upgradeable and acts on only the flags in its published
 * source, so the two that would weaken the guarantees above are refused: a partial fill (0x01),
 * which loosens the minimum, and extra ETH (0x02), which lets more ETH be attached than is swapped.
 */
const REFUSED_FLAGS = 0x01n | 0x02n;
const FLAG_FEE_ON_OUTPUT = 0x40n;
const FLAG_FEE_IS_SHARE = 0x80n;
/** A quote older than this is asked for again rather than sent to the wallet. */
export const QUOTE_LIFE_MS = 45_000;
/** Left behind when swapping a whole ETH balance on Base, to pay for the transaction: 0.0003 ETH. */
export const NATIVE_GAS_RESERVE = 300_000_000_000_000n;
/**
 * The same for the networks a bridge starts from, in each network's own coin. A bridge
 * transaction can use around 500,000 gas, so these are that much gas at a busy price:
 * Ethereum 0.005 ETH (10 gwei), Arbitrum 0.0005 ETH (1 gwei), BNB Chain 0.002 BNB (4 gwei).
 * They are estimates, deliberately on the high side; "Max" leaves this much unspent.
 */
const GAS_RESERVE_BY_CHAIN: Record<number, bigint> = {
  [BASE_CHAIN_ID]: NATIVE_GAS_RESERVE,
  1: 5_000_000_000_000_000n,
  42161: 500_000_000_000_000n,
  56: 2_000_000_000_000_000n,
};
const LARGEST_GAS_RESERVE = Object.values(GAS_RESERVE_BY_CHAIN).reduce((a, b) => (a > b ? a : b));

/** How much of a network's coin to leave for gas. A network with no figure gets the largest. */
export function gasReserve(chainId: number): bigint {
  return GAS_RESERVE_BY_CHAIN[chainId] ?? LARGEST_GAS_RESERVE;
}

/** What this site takes from a swap: a share of the USDC, paid to one wallet. Null for nothing. */
export interface SwapFee {
  bps: number;
  recipient: string;
}

/** Reads the fee settings. Anything missing, malformed or above the cap means no fee at all. */
export function swapFee(bps: string | undefined, recipient: string | undefined): SwapFee | null {
  if (!bps || !recipient || !/^\d+$/.test(bps) || !isAddress(recipient, { strict: false })) return null;
  const n = Number(bps);
  return n >= 1 && n <= MAX_FEE_BPS ? { bps: n, recipient } : null;
}

/** What this site charges on a swap unless told otherwise: 0.1%. */
export const DEFAULT_FEE_BPS = 10;
export const SWAP_FEE = swapFee(process.env.NEXT_PUBLIC_SWAP_FEE_BPS || String(DEFAULT_FEE_BPS), process.env.NEXT_PUBLIC_SWAP_FEE_RECIPIENT);
/** Names this site to KyberSwap, which gives named callers a higher request limit. */
export const SWAP_CLIENT_ID = process.env.NEXT_PUBLIC_SWAP_CLIENT_ID || 'usdc-swap';

export interface SwapToken {
  address: string;
  symbol: string;
  name: string;
  decimals: number;
  priceUSD?: string;
  verificationStatus?: string;
}

/** A quoted swap: KyberSwap's route and the transaction it built for it, put together. */
export interface Quote {
  amountIn: string;
  amountOut: string;
  gasUsd?: string;
  exchanges: string[];
  routerAddress: string;
  data: string;
  transactionValue: string;
}

const same = (a: string | undefined, b: string) => !!a && a.toLowerCase() === b.toLowerCase();
export const isNative = (address: string) => same(address, NATIVE_TOKEN);

/** "1.5" of an 18-decimal token -> 1500000000000000000n. Null when it is not a positive amount. */
export function toBaseUnits(text: string, decimals: number): bigint | null {
  const t = text.trim().replace(/,/g, '');
  if (!/^\d*\.?\d*$/.test(t) || !/\d/.test(t)) return null;
  if ((t.split('.')[1] ?? '').length > decimals) return null;
  try {
    const v = parseUnits(t, decimals);
    return v > 0n ? v : null;
  } catch {
    return null;
  }
}

/** Base units -> a readable number with at most `places` decimals, trailing zeros dropped. */
export function fromBaseUnits(value: bigint, decimals: number, places = 6): string {
  const [whole = '0', frac = ''] = formatUnits(value, decimals).split('.');
  const cut = frac.slice(0, places).replace(/0+$/, '');
  return cut ? `${whole}.${cut}` : whole;
}

/** How much of a balance "Max" should fill in: all of a token, or the network's coin less some for gas. */
export function maxSpend(token: SwapToken, balance: bigint, chainId: number = BASE_CHAIN_ID): bigint {
  if (!isNative(token.address)) return balance;
  const reserve = gasReserve(chainId);
  return balance > reserve ? balance - reserve : 0n;
}

/**
 * Tokens matching what was typed: an exact address, or a symbol or name. USDC itself is left
 * out. Unverified tokens are only ever found by their full address, never by name, because a
 * name is free to imitate.
 */
export function searchTokens(tokens: SwapToken[], typed: string, limit = 6): SwapToken[] {
  const q = typed.trim().toLowerCase();
  const usable = tokens.filter((t) => !same(t.address, BASE_USDC));
  if (/^0x[0-9a-f]{40}$/.test(q)) return usable.filter((t) => t.address.toLowerCase() === q);
  const verified = usable.filter((t) => t.verificationStatus === 'verified');
  if (!q) return verified.slice(0, limit);
  const rank = (t: SwapToken) => {
    const s = t.symbol.toLowerCase();
    return s === q ? 0 : s.startsWith(q) ? 1 : t.name.toLowerCase().includes(q) || s.includes(q) ? 2 : 3;
  };
  return verified
    .map((t, i) => ({ t, r: rank(t), i }))
    .filter((x) => x.r < 3)
    .sort((a, b) => a.r - b.r || a.i - b.i)
    .slice(0, limit)
    .map((x) => x.t);
}

export interface Holding {
  token: SwapToken;
  balance: bigint;
}

/**
 * The tokens a wallet holds that can be swapped, most valuable first. `balances` is keyed by
 * lower-case token address. Tokens with no listed price come last, in list order.
 */
export function heldTokens(tokens: SwapToken[], balances: Map<string, bigint>, limit = 8): Holding[] {
  const worth = (h: Holding) => {
    const price = listedPrice(h.token);
    return price === null ? -1 : (Number(h.balance) / 10 ** h.token.decimals) * price;
  };
  return tokens
    .filter((t) => !same(t.address, BASE_USDC))
    .map((token) => ({ token, balance: balances.get(token.address.toLowerCase()) ?? 0n }))
    .filter((h) => h.balance > 0n)
    .map((h, i) => ({ h, w: worth(h), i }))
    .sort((a, b) => b.w - a.w || a.i - b.i)
    .slice(0, limit)
    .map((x) => x.h);
}

const kyberAddress = (token: SwapToken) => (isNative(token.address) ? KYBER_NATIVE : token.address);

/** The request for a route into USDC, with this site's fee on the USDC when one is set. */
export function routeUrl(token: SwapToken, amount: bigint, fee: SwapFee | null): string {
  const q = new URLSearchParams({ tokenIn: kyberAddress(token), tokenOut: BASE_USDC, amountIn: amount.toString() });
  if (fee) {
    q.set('feeAmount', String(fee.bps));
    q.set('isInBps', 'true');
    q.set('chargeFeeBy', 'currency_out');
    q.set('feeReceiver', fee.recipient);
  }
  return `${KYBER_API}/routes?${q}`;
}

interface Desc {
  srcToken: string;
  dstToken: string;
  feeReceivers: readonly string[];
  feeAmounts: readonly bigint[];
  dstReceiver: string;
  amount: bigint;
  minReturnAmount: bigint;
  flags: bigint;
  permit: string;
}

/** The swap described inside the transaction itself, or null when it is not one of the router's swaps. */
function swapInside(data: unknown): Desc | null {
  if (typeof data !== 'string' || !/^0x[0-9a-fA-F]+$/.test(data)) return null;
  try {
    const call = decodeFunctionData({ abi: KYBER_SWAP_ABI, data: data as `0x${string}` });
    return (call.functionName === 'swap' ? call.args[0].desc : call.args[1]) as Desc;
  } catch {
    return null;
  }
}

/** The least USDC the transaction lets the wallet end up with; below it the swap reverts. */
export function minimumOut(quote: Quote): bigint {
  return swapInside(quote.data)?.minReturnAmount ?? 0n;
}

/**
 * Why a quote must not be used, or null when it is exactly the swap that was asked for:
 * this token and amount, paying USDC to this wallet, sent to KyberSwap's own router, with no
 * fee but the one this site is set to take. The quote comes from a third party and decides
 * what the wallet is asked to sign, so nothing is taken on its word: every fact is read out of
 * the transaction data, which is what the router acts on.
 */
export function quoteProblem(quote: Quote, token: SwapToken, amount: bigint, wallet: string, fee: SwapFee | null): string | null {
  if (!quote || typeof quote !== 'object') return 'The quote is incomplete';
  if (!same(quote.routerAddress, KYBER_ROUTER)) return 'The quote sends to an unknown contract';
  const desc = swapInside(quote.data);
  if (!desc) return 'The transaction is not a swap we recognise';
  if (!same(desc.srcToken, kyberAddress(token)) || desc.amount !== amount) return 'The transaction spends something other than what you entered';
  if (!same(desc.dstToken, BASE_USDC)) return 'The transaction does not pay out USDC';
  if (!same(desc.dstReceiver, wallet)) return 'The transaction pays a different wallet';
  if (desc.permit !== '0x') return 'The transaction carries a spending permit';
  if ((desc.flags & REFUSED_FLAGS) !== 0n) return 'The transaction uses an option we do not allow';
  // A fee may only come out of the USDC, as the share this site is set to take, to its wallet.
  // Any other fee, and any fee taken from the wallet's own tokens, is refused.
  if (desc.feeReceivers.length !== desc.feeAmounts.length) return 'The transaction has an unreadable fee';
  if (desc.feeReceivers.length > 0) {
    const share = FLAG_FEE_ON_OUTPUT | FLAG_FEE_IS_SHARE;
    const ours = !!fee && desc.feeReceivers.length === 1 && same(desc.feeReceivers[0], fee.recipient) && desc.feeAmounts[0] === BigInt(fee.bps) && (desc.flags & share) === share;
    if (!ours) return 'The transaction takes a fee we did not set';
  } else if (fee) {
    return 'The transaction leaves out the fee';
  }
  let value: bigint, expected: bigint;
  try {
    value = BigInt(quote.transactionValue ?? '0');
    expected = BigInt(quote.amountOut);
  } catch {
    return 'The quote has unreadable amounts';
  }
  if (quote.amountIn !== amount.toString()) return 'The quote is for a different amount';
  if (value !== (isNative(token.address) ? amount : 0n)) return 'The quote spends a different amount of ETH';
  const min = desc.minReturnAmount;
  if (min <= 0n || min > expected) return 'The quote has unreadable amounts';
  if (min < (expected * MIN_OUT_FLOOR_BPS) / 10_000n) return 'The quote allows more slippage than asked for';
  return null;
}

/**
 * A token's listed price in dollars, or null when it has none that can be used. Zero, a
 * negative, an empty value and anything that is not a plain decimal number all count as no
 * price: such a token is unpriced, never priced at nothing.
 */
export function listedPrice(token: Pick<SwapToken, 'priceUSD'>): number | null {
  const raw: unknown = token.priceUSD;
  const price = typeof raw === 'number' ? raw : typeof raw === 'string' && /^\d+(\.\d+)?(e[+-]?\d+)?$/i.test(raw) ? Number(raw) : NaN;
  return Number.isFinite(price) && price > 0 ? price : null;
}

/**
 * How far below the token's listed price the swap pays, as a percentage, or null when there is
 * no listed price. Thin liquidity shows up here: a small pool can quote far below the price.
 */
export function quoteShortfall(quote: Pick<Quote, 'amountOut'>, token: SwapToken, amount: bigint): number | null {
  const price = listedPrice(token);
  if (price === null) return null;
  const worth = Number(formatUnits(amount, token.decimals)) * price;
  const paid = Number(formatUnits(BigInt(quote.amountOut), 6));
  return worth > 0 ? ((worth - paid) / worth) * 100 : null;
}

/** Above this shortfall the swap is not offered at all. */
export const MAX_SHORTFALL_PCT = 15;
/** Above this one it is offered with a warning. */
export const WARN_SHORTFALL_PCT = 3;

export type PriceVerdict = 'ok' | 'warn' | 'refuse' | 'unknown';

/** Whether the quoted price may be swapped at. A price that cannot be checked is never 'ok'. */
export function priceVerdict(quote: Pick<Quote, 'amountOut'>, token: SwapToken, amount: bigint): PriceVerdict {
  const shortfall = quoteShortfall(quote, token, amount);
  if (shortfall === null || !Number.isFinite(shortfall)) return 'unknown';
  return shortfall > MAX_SHORTFALL_PCT ? 'refuse' : shortfall > WARN_SHORTFALL_PCT ? 'warn' : 'ok';
}

/** What the swap costs: this site's share of the USDC, in USDC base units, and the network fee in dollars. */
export function quoteCosts(quote: Quote, fee: SwapFee | null): { feeUsdc: bigint; networkUsd: number } {
  // The quoted amount is what is left after the fee, so the fee is worked back from it.
  const feeUsdc = fee ? (BigInt(quote.amountOut) * BigInt(fee.bps)) / BigInt(10_000 - fee.bps) : 0n;
  return { feeUsdc, networkUsd: Number(quote.gasUsd) || 0 };
}

export class SwapError extends Error {}

const NO_ROUTE = 'No exchange on Base can swap this amount of that token.';

async function ask(url: string, init: RequestInit): Promise<Record<string, any>> {
  let res: Response;
  try {
    res = await fetch(url, { ...init, headers: { ...init.headers, 'x-client-id': SWAP_CLIENT_ID } });
  } catch {
    throw new SwapError('Could not reach the swap service. Check your connection and try again.');
  }
  const json = await res.json().catch(() => null);
  if (res.status === 429) throw new SwapError('Too many quotes from this connection. Wait a minute and try again.');
  // 4008: no route. 4011: token unknown to the service. 4000 with these: amount too small or large to route.
  if ([4008, 4010, 4011].includes(json?.code)) throw new SwapError(NO_ROUTE);
  if (!res.ok || json?.code !== 0 || !json.data) throw new SwapError(`The swap service refused the request${typeof json?.message === 'string' ? `: ${json.message}` : ` (${res.status})`}.`);
  return json.data;
}

/** Asks KyberSwap for a route, then for the transaction that carries it out, and checks the result. */
export async function fetchQuote(token: SwapToken, amount: bigint, wallet: string, fee: SwapFee | null = SWAP_FEE): Promise<Quote> {
  const { routeSummary } = await ask(routeUrl(token, amount, fee), {});
  if (!routeSummary) throw new SwapError(NO_ROUTE);
  const built = await ask(`${KYBER_API}/route/build`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ routeSummary, sender: wallet, recipient: wallet, slippageTolerance: SLIPPAGE_BPS }),
  });
  const names = Array.isArray(routeSummary.route) ? routeSummary.route.flat().map((hop: { exchange?: unknown }) => hop?.exchange) : [];
  const quote: Quote = {
    amountIn: String(built.amountIn),
    amountOut: String(built.amountOut),
    gasUsd: built.gasUsd,
    exchanges: [...new Set<string>(names.filter((n: unknown): n is string => typeof n === 'string'))],
    routerAddress: built.routerAddress,
    data: built.data,
    transactionValue: String(built.transactionValue ?? '0'),
  };
  const problem = quoteProblem(quote, token, amount, wallet, fee);
  if (problem) throw new SwapError(`${problem}. Nothing was sent to your wallet.`);
  return quote;
}

export async function fetchTokens(chainId: number = BASE_CHAIN_ID): Promise<SwapToken[]> {
  const res = await fetch(`${TOKEN_LIST_API}/tokens?chains=${chainId}`);
  if (!res.ok) throw new SwapError('Could not load the list of tokens.');
  const json = await res.json();
  const list = json?.tokens?.[String(chainId)];
  if (!Array.isArray(list)) throw new SwapError('Could not load the list of tokens.');
  return list.filter((t: SwapToken) => typeof t?.address === 'string' && typeof t.symbol === 'string' && Number.isInteger(t.decimals));
}
