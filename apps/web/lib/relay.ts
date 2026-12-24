/**
 * Bringing a token from another network to USDC on Base, through Relay (relay.link). This file
 * is the pure part: what to ask for, checking that the order and the transaction that come back
 * are the ones asked for, and reading a bridge's progress.
 *
 * Relay pays out against an order: who is paid, in what, the least they get, and by when. The
 * order's id is a hash of all of that, and the deposit the wallet signs carries that id. So the
 * id is worked out again here from the order, and the transaction is required to pay Relay's
 * known contract, in the wallet's name, for exactly that id and exactly the amount entered.
 * What cannot be checked is whether Relay then fills the order; if it does not, the order's
 * refunds, also checked here, go back to the same wallet.
 */
import { decodeFunctionData, hashStruct, parseAbi } from 'viem';
import { BASE_USDC, isNative, type SwapFee, type SwapToken } from './swap';
import type { Progress, Source } from './bridge';

export const RELAY_API = 'https://api.relay.link';
/**
 * Relay's depository, the same address on Ethereum, Arbitrum, BNB Chain and Base. Taken from
 * Relay's own list of networks (GET /chains) and fixed here, so a quote cannot name another.
 */
export const RELAY_DEPOSITORY = '0x4cd00e387622c35bddb9b4c962c136462338bc31';
/** Relay's names for the networks, as its orders write them. */
const RELAY_CHAIN: Record<number, string> = { 1: 'ethereum', 42161: 'arbitrum', 56: 'bnb' };
const RELAY_BASE = 'base';
const BASE_ID = 8453;
export const RELAY_SLIPPAGE_BPS = 50;
/** The order's minimum may sit this far under its estimate: the slippage asked for, plus rounding. */
const MIN_OUT_FLOOR_BPS = 9_900n;

export const DEPOSITORY_ABI = parseAbi([
  'function depositNative(address depositor, bytes32 id)',
  'function depositErc20(address depositor, address token, uint256 amount, bytes32 id)',
]);

/** The typed-data shape Relay hashes an order with. Copied from its settlement SDK. */
const ORDER_TYPES = {
  Order: [
    { name: 'version', type: 'string' },
    { name: 'solverChainId', type: 'string' },
    { name: 'solver', type: 'address' },
    { name: 'salt', type: 'uint256' },
    { name: 'inputs', type: 'Input[]' },
    { name: 'output', type: 'Output' },
    { name: 'fees', type: 'Fee[]' },
  ],
  Input: [
    { name: 'payment', type: 'InputPayment' },
    { name: 'refunds', type: 'InputRefund[]' },
  ],
  InputPayment: [
    { name: 'chainId', type: 'string' },
    { name: 'currency', type: 'bytes' },
    { name: 'amount', type: 'uint256' },
    { name: 'weight', type: 'uint256' },
  ],
  InputRefund: [
    { name: 'chainId', type: 'string' },
    { name: 'recipient', type: 'bytes' },
    { name: 'currency', type: 'bytes' },
    { name: 'minimumAmount', type: 'uint256' },
    { name: 'deadline', type: 'uint32' },
    { name: 'extraData', type: 'bytes' },
  ],
  Output: [
    { name: 'chainId', type: 'string' },
    { name: 'payments', type: 'OutputPayment[]' },
    { name: 'deadline', type: 'uint32' },
    { name: 'calls', type: 'bytes[]' },
    { name: 'extraData', type: 'bytes' },
  ],
  OutputPayment: [
    { name: 'recipient', type: 'bytes' },
    { name: 'currency', type: 'bytes' },
    { name: 'minimumAmount', type: 'uint256' },
    { name: 'expectedAmount', type: 'uint256' },
  ],
  Fee: [
    { name: 'recipientChainId', type: 'string' },
    { name: 'recipient', type: 'bytes' },
    { name: 'currencyChainId', type: 'string' },
    { name: 'currency', type: 'bytes' },
    { name: 'amount', type: 'uint256' },
  ],
} as const;

interface RelayRefund {
  chainId: string;
  recipient: string;
  currency: string;
  minimumAmount: string;
  deadline: number;
  extraData: string;
}

export interface RelayOrder {
  version: string;
  solverChainId: string;
  solver: string;
  salt: string;
  inputs: { payment: { chainId: string; currency: string; amount: string; weight: string }; refunds: RelayRefund[] }[];
  output: {
    chainId: string;
    payments: { recipient: string; currency: string; minimumAmount: string; expectedAmount: string }[];
    deadline: number;
    calls: string[];
    extraData: string;
  };
  fees: { recipientChainId: string; recipient: string; currencyChainId: string; currency: string; amount: string }[];
}

interface RelayAmount {
  currency?: { chainId?: number; address?: string };
  amount?: string;
  amountUsd?: string | null;
}

export interface RelayQuote {
  requestId: string;
  steps: { id: string; kind: string; items: { data: { to: string; data: string; value: string; chainId: number } }[] }[];
  fees?: { gas?: RelayAmount; relayer?: RelayAmount; app?: RelayAmount };
  details?: { timeEstimate?: number };
  protocol?: { v2?: { orderId: string; orderData: RelayOrder; paymentDetails?: { depository?: string } } };
}

const same = (a: string | undefined, b: string) => typeof a === 'string' && a.toLowerCase() === b.toLowerCase();
const HASH = /^0x[0-9a-f]{64}$/i;
const ADDRESS = /^0x[0-9a-f]{40}$/i;
const HEX = /^0x([0-9a-f]{2})*$/i;

/**
 * The id of an order, worked out from the order itself. Addresses are hashed as their 20 bytes,
 * so only orders between the networks used here, which all write addresses the same way, are
 * read. Throws on anything that is not such an order.
 */
export function orderId(order: RelayOrder): string {
  const address = (a: string) => {
    if (!ADDRESS.test(a)) throw new Error('not an address');
    return a.toLowerCase() as `0x${string}`;
  };
  const bytes = (b: string) => {
    if (!HEX.test(b)) throw new Error('not bytes');
    return b.toLowerCase() as `0x${string}`;
  };
  return hashStruct({
    types: ORDER_TYPES,
    primaryType: 'Order',
    data: {
      version: order.version,
      solverChainId: order.solverChainId,
      solver: address(order.solver),
      salt: BigInt(order.salt),
      inputs: order.inputs.map((i) => ({
        payment: { chainId: i.payment.chainId, currency: address(i.payment.currency), amount: BigInt(i.payment.amount), weight: BigInt(i.payment.weight) },
        refunds: i.refunds.map((r) => ({ chainId: r.chainId, recipient: address(r.recipient), currency: address(r.currency), minimumAmount: BigInt(r.minimumAmount), deadline: r.deadline, extraData: bytes(r.extraData) })),
      })),
      output: {
        chainId: order.output.chainId,
        payments: order.output.payments.map((p) => ({ recipient: address(p.recipient), currency: address(p.currency), minimumAmount: BigInt(p.minimumAmount), expectedAmount: BigInt(p.expectedAmount) })),
        deadline: order.output.deadline,
        calls: order.output.calls.map(bytes),
        extraData: bytes(order.output.extraData),
      },
      fees: order.fees.map((f) => ({ recipientChainId: f.recipientChainId, recipient: address(f.recipient), currencyChainId: f.currencyChainId, currency: address(f.currency), amount: BigInt(f.amount) })),
    },
  });
}

/** What Relay is asked for. The wallet is payer, payee and the one refunded. */
export function relayRequest(source: Source, token: SwapToken, amount: bigint, wallet: string, fee: SwapFee | null) {
  return {
    user: wallet,
    recipient: wallet,
    refundTo: wallet,
    originChainId: source.id,
    destinationChainId: BASE_ID,
    originCurrency: token.address,
    destinationCurrency: BASE_USDC,
    amount: amount.toString(),
    tradeType: 'EXACT_INPUT',
    slippageTolerance: String(RELAY_SLIPPAGE_BPS),
    ...(fee ? { appFees: [{ recipient: fee.recipient, fee: String(fee.bps) }] } : {}),
  };
}

/** The share of the entered amount our fee comes to, in the entered token. */
const feeOf = (amount: bigint, fee: SwapFee | null) => (fee ? (amount * BigInt(fee.bps)) / 10_000n : 0n);

/**
 * Why a quote must not be used, or null when it is the one asked for. The order is read, its id
 * worked out again, and the deposit required to commit to that id.
 */
export function relayProblem(quote: RelayQuote, source: Source, token: SwapToken, amount: bigint, wallet: string, fee: SwapFee | null, nowMs: number): string | null {
  const v2 = quote?.protocol?.v2;
  const order = v2?.orderData;
  if (!v2 || !order || !Array.isArray(quote.steps) || !HASH.test(quote.requestId ?? '')) return 'The quote is incomplete';
  const sourceChain = RELAY_CHAIN[source.id];
  if (!sourceChain) return 'The quote is for another network';

  let id: string;
  try {
    id = orderId(order);
  } catch {
    return 'The quote has an order we cannot read';
  }
  if (!same(v2.orderId, id)) return 'The quote does not match its own order';
  if (order.version !== 'v1') return 'The quote is a kind of order we do not recognise';

  try {
    // What is paid in: one payment, of the entered token and amount, on the network chosen.
    if (order.inputs.length !== 1) return 'The quote takes more than one payment';
    const { payment, refunds } = order.inputs[0]!;
    if (payment.chainId !== sourceChain) return 'The quote is for another network';
    // An order for a different token means Relay would swap first, through a contract this
    // site cannot read. Those routes are not offered.
    if (!same(payment.currency, token.address)) return `${token.symbol} cannot be bridged directly. Swap it to ${source.coin} or USDC on ${source.label} first`;
    if (BigInt(payment.amount) !== amount) return 'The quote is for something other than what you entered';
    // If it fails, the money goes back to the same wallet, here or on Base.
    if (refunds.length === 0) return 'The quote has no refund';
    // A refund is the entered token where it was sent from, or USDC on Base, and still open.
    for (const r of refunds) {
      if (!same(r.recipient, wallet) || (r.chainId !== sourceChain && r.chainId !== RELAY_BASE)) return 'The quote refunds a different wallet';
      if (!same(r.currency, r.chainId === sourceChain ? token.address : BASE_USDC)) return 'The quote refunds a different token';
      if (!(r.deadline * 1000 > nowMs)) return 'The quote has expired';
    }

    // What is paid out: USDC on Base, to the same wallet, and nothing else done with it.
    const out = order.output;
    if (out.chainId !== RELAY_BASE) return 'The quote pays out on another network';
    if (out.payments.length !== 1 || out.calls.length !== 0) return 'The quote does more than pay you';
    const paid = out.payments[0]!;
    if (!same(paid.recipient, wallet)) return 'The quote pays a different wallet';
    if (!same(paid.currency, BASE_USDC)) return 'The quote does not pay out USDC';
    const min = BigInt(paid.minimumAmount);
    const expected = BigInt(paid.expectedAmount);
    if (min <= 0n || min > expected) return 'The quote has unreadable amounts';
    if (min < (expected * MIN_OUT_FLOOR_BPS) / 10_000n) return 'The quote allows more slippage than asked for';
    if (!(out.deadline * 1000 > nowMs)) return 'The quote has expired';

    // Our fee is a share of what is sent, in the same token, and nothing more. Relay keeps it
    // off the order, so an order that lists fees of its own is not one we asked for.
    if (order.fees.length !== 0) return 'The quote takes a fee we did not set';
    const app = quote.fees?.app;
    const charged = BigInt(app?.amount ?? '0');
    const ours = feeOf(amount, fee);
    if (charged > ours + 1n || (charged > 0n && !same(app?.currency?.address, token.address))) return 'The quote takes a fee we did not set';
    if (fee && charged + 1n < ours) return 'The quote takes a fee we did not set';

    // The transaction: only a token approval, which this site writes itself, and the deposit.
    if (v2.paymentDetails?.depository && !same(v2.paymentDetails.depository, RELAY_DEPOSITORY)) return 'The quote sends to an unknown contract';
    const native = isNative(token.address);
    const deposits = quote.steps.filter((s) => s.id === 'deposit');
    if (deposits.length !== 1 || quote.steps.some((s) => s.kind !== 'transaction' || (s.id !== 'deposit' && (s.id !== 'approve' || native)))) return 'The quote has a step we do not recognise';
    if (deposits[0]!.items.length !== 1) return 'The quote has a step we do not recognise';
    const tx = deposits[0]!.items[0]!.data;
    if (!same(tx.to, RELAY_DEPOSITORY)) return 'The quote sends to an unknown contract';
    if (tx.chainId !== source.id) return 'The quote is for another network';
    const call = decodeFunctionData({ abi: DEPOSITORY_ABI, data: tx.data as `0x${string}` });
    const value = BigInt(tx.value ?? '0');
    if (!same(call.args[0], wallet)) return 'The transaction deposits for a different wallet';
    if (!same(call.args[call.args.length - 1] as string, id)) return 'The transaction is not for the order quoted';
    if (call.functionName === 'depositNative') {
      if (!native || value !== amount) return `The transaction spends a different amount of ${source.coin}`;
    } else {
      if (native || value !== 0n) return `The transaction spends ${source.coin} you did not enter`;
      if (!same(call.args[1], token.address) || call.args[2] !== amount) return 'The transaction spends something other than what you entered';
    }
  } catch {
    return 'The quote is not a bridge we recognise';
  }
  return null;
}

/** The deposit a checked quote asks the wallet to sign. Call only after `relayProblem` passes. */
export function relayDeposit(quote: RelayQuote): { data: `0x${string}`; value: bigint } {
  const tx = quote.steps.find((s) => s.id === 'deposit')!.items[0]!.data;
  return { data: tx.data as `0x${string}`, value: BigInt(tx.value ?? '0') };
}

const usd = (a: RelayAmount | undefined): number | null => {
  const n = Number(a?.amountUsd);
  return a?.amountUsd != null && Number.isFinite(n) && n >= 0 ? n : null;
};

/**
 * What the screen shows. The two USDC amounts come from the checked order; the fees in dollars
 * and the time are Relay's own estimates and are shown as such.
 */
export function relayCosts(quote: RelayQuote): { expected: bigint; minimum: bigint; relayUsd: number | null; networkUsd: number | null; seconds: number | null } {
  const paid = quote.protocol!.v2!.orderData.output.payments[0]!;
  const seconds = quote.details?.timeEstimate;
  return {
    expected: BigInt(paid.expectedAmount),
    minimum: BigInt(paid.minimumAmount),
    relayUsd: usd(quote.fees?.relayer),
    networkUsd: usd(quote.fees?.gas),
    seconds: typeof seconds === 'number' && seconds >= 0 ? seconds : null,
  };
}

/* ------------------------------------------------------------------ progress */

export interface RelayStatus {
  status: string;
  refundFailReason?: string | null;
}

/** Where a bridge has got to, from Relay's status for the request. */
export function relayProgress(status: RelayStatus | null, source: Source): Progress {
  switch (status?.status) {
    case undefined:
    case 'waiting':
    case 'depositing':
      return { stepsDone: 1, outcome: 'working', text: `Sent on ${source.label}. Waiting for Relay to see it.` };
    case 'pending':
      return { stepsDone: 1, outcome: 'working', text: `Crossing from ${source.label} to Base.` };
    case 'submitted':
      return { stepsDone: 2, outcome: 'working', text: 'Being paid out on Base.' };
    case 'success':
      return { stepsDone: 4, outcome: 'done', text: 'Done. The USDC is in your wallet on Base.' };
    case 'refund':
      return { stepsDone: 1, outcome: 'refunded', text: `Refunded to your wallet on ${source.label}. It may not be the full amount.` };
    case 'failure':
      // Relay writes "N/A" where there is no reason, on every status including success.
      return status.refundFailReason && status.refundFailReason !== 'N/A'
        ? { stepsDone: 1, outcome: 'stuck', text: 'This did not complete and the refund did not go through by itself. Contact us with the transaction below.' }
        : { stepsDone: 1, outcome: 'working', text: `The payout on Base did not go through. Relay tries again or refunds you on ${source.label}. This can take a while.` };
    default:
      return { stepsDone: 1, outcome: 'working', text: 'In progress.' };
  }
}

/* -------------------------------------------------------------------- fetching */

export class RelayError extends Error {}

/** Asks Relay for a quote and checks it. Called from the browser: Relay needs no key for this. */
export async function fetchRelayQuote(source: Source, token: SwapToken, amount: bigint, wallet: string, fee: SwapFee | null): Promise<RelayQuote> {
  let res: Response;
  try {
    res = await fetch(`${RELAY_API}/quote`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(relayRequest(source, token, amount, wallet, fee)) });
  } catch {
    throw new RelayError('Could not reach the bridge service. Check your connection and try again.');
  }
  const json = await res.json().catch(() => null);
  if (res.status === 429) throw new RelayError('Too many quotes from this connection. Wait a minute and try again.');
  if (!res.ok || !json?.steps) {
    const code = typeof json?.errorCode === 'string' ? json.errorCode : '';
    if (code === 'AMOUNT_TOO_LOW') throw new RelayError('That amount is too small to bridge. The fees would take most of it.');
    if (code === 'NO_SWAP_ROUTES_FOUND' || code === 'UNSUPPORTED_ROUTE' || code === 'INSUFFICIENT_LIQUIDITY') throw new RelayError(`Relay cannot bring this amount of ${token.symbol} from ${source.label} to Base.`);
    throw new RelayError(`The bridge service is not available (${res.status}).`);
  }
  const quote = json as RelayQuote;
  const problem = relayProblem(quote, source, token, amount, wallet, fee, Date.now());
  if (problem) throw new RelayError(`${problem}. Nothing was sent to your wallet.`);
  return quote;
}

/** Relay's status for a request. */
export async function fetchRelayStatus(requestId: string): Promise<RelayStatus> {
  if (!HASH.test(requestId)) throw new RelayError('Could not read the status.');
  const res = await fetch(`${RELAY_API}/intents/status/v3?requestId=${requestId}`);
  const json = await res.json().catch(() => null);
  if (!res.ok || typeof json?.status !== 'string') throw new RelayError('Could not read the status.');
  return json as RelayStatus;
}
