import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { encodeFunctionData } from 'viem';
import { SOURCES } from './bridge';
import { DEPOSITORY_ABI, orderId, RELAY_DEPOSITORY, relayCosts, relayDeposit, relayProblem, relayProgress, relayRequest, type RelayQuote } from './relay';
import { BASE_USDC, NATIVE_TOKEN, type SwapFee, type SwapToken } from './swap';

/** Two quotes Relay really gave, on 2026-12-23, trimmed to the fields that are read. */
const load = (name: string): RelayQuote => JSON.parse(readFileSync(new URL(`./fixtures/relay-${name}.json`, import.meta.url), 'utf8'));
const WALLET = '0xdbaAa496F2a6B63Fc5759aB6AF9aAE81f432F483';
const OTHER = '0x2222222222222222222222222222222222222222';
const FEE: SwapFee = { bps: 10, recipient: '0x4C9A2b62829CC70c43Bc0f471ACF96A6D1c995e5' };
const [ETHEREUM, ARBITRUM, BNB] = SOURCES;
const ETH: SwapToken = { address: NATIVE_TOKEN, symbol: 'ETH', name: 'ETH', decimals: 18, verificationStatus: 'verified' };
const USDT: SwapToken = { address: '0xFd086bC7CD5C481DCC9C85ebE478A1C0b69FCbb9', symbol: 'USDT', name: 'Tether', decimals: 6, verificationStatus: 'verified' };
const ETH_AMOUNT = 10n ** 16n;
const USDT_AMOUNT = 20_000_000n;
/** A moment before the fixtures' orders run out. */
const NOW = 1_798_068_300_000;

const eth = (change?: (q: RelayQuote) => void) => {
  const q = load('eth');
  change?.(q);
  return relayProblem(q, ETHEREUM, ETH, ETH_AMOUNT, WALLET, FEE, NOW);
};
const usdt = (change?: (q: RelayQuote) => void) => {
  const q = load('usdt');
  change?.(q);
  return relayProblem(q, ARBITRUM, USDT, USDT_AMOUNT, WALLET, FEE, NOW);
};
const order = (q: RelayQuote) => q.protocol!.v2!.orderData;
/** Makes the quote consistent again after its order was changed, as a dishonest service would. */
const reseal = (q: RelayQuote) => {
  const id = orderId(order(q));
  q.protocol!.v2!.orderId = id;
  const tx = q.steps.find((s) => s.id === 'deposit')!.items[0]!.data;
  const payment = order(q).inputs[0]!.payment;
  tx.data =
    payment.currency === NATIVE_TOKEN
      ? encodeFunctionData({ abi: DEPOSITORY_ABI, functionName: 'depositNative', args: [WALLET, id as `0x${string}`] })
      : encodeFunctionData({ abi: DEPOSITORY_ABI, functionName: 'depositErc20', args: [WALLET, payment.currency as `0x${string}`, BigInt(payment.amount), id as `0x${string}`] });
};

describe('orderId', () => {
  it('works out the same id Relay gave for its own orders', () => {
    for (const name of ['eth', 'usdt']) {
      const q = load(name);
      expect(orderId(order(q))).toBe(q.protocol!.v2!.orderId);
    }
  });
  it('changes when anything in the order changes', () => {
    const q = load('eth');
    const before = orderId(order(q));
    order(q).output.payments[0]!.minimumAmount = '1';
    expect(orderId(order(q))).not.toBe(before);
  });
  it('refuses an order with something that is not an address', () => {
    const q = load('eth');
    order(q).output.payments[0]!.recipient = 'someone.eth';
    expect(() => orderId(order(q))).toThrow();
  });
});

describe('relayRequest', () => {
  it('asks for USDC on Base to the same wallet, with our fee', () => {
    expect(relayRequest(ARBITRUM, USDT, USDT_AMOUNT, WALLET, FEE)).toEqual({
      user: WALLET, recipient: WALLET, refundTo: WALLET, originChainId: 42161, destinationChainId: 8453, originCurrency: USDT.address, destinationCurrency: BASE_USDC,
      amount: '20000000', tradeType: 'EXACT_INPUT', slippageTolerance: '50', appFees: [{ recipient: FEE.recipient, fee: '10' }],
    });
    expect(relayRequest(ETHEREUM, ETH, 1n, WALLET, null)).not.toHaveProperty('appFees');
  });
});

describe('relayProblem', () => {
  it('accepts the quotes Relay really gave', () => {
    expect(eth()).toBeNull();
    expect(usdt()).toBeNull();
  });

  it('refuses a quote whose order was changed without changing its id', () => {
    expect(eth((q) => (order(q).output.payments[0]!.minimumAmount = '1'))).toBe('The quote does not match its own order');
    expect(eth((q) => (order(q).output.payments[0]!.recipient = OTHER))).toBe('The quote does not match its own order');
  });

  it('refuses an honest-looking order that pays or refunds someone else', () => {
    expect(eth((q) => ((order(q).output.payments[0]!.recipient = OTHER), reseal(q)))).toBe('The quote pays a different wallet');
    expect(eth((q) => ((order(q).inputs[0]!.refunds[0]!.recipient = OTHER), reseal(q)))).toBe('The quote refunds a different wallet');
    expect(eth((q) => ((order(q).inputs[0]!.refunds[1]!.chainId = 'solana'), reseal(q)))).toBe('The quote refunds a different wallet');
    expect(eth((q) => ((order(q).inputs[0]!.refunds = []), reseal(q)))).toBe('The quote has no refund');
  });

  it('refuses a refund in another token, or one that has already run out', () => {
    expect(eth((q) => ((order(q).inputs[0]!.refunds[0]!.currency = OTHER), reseal(q)))).toBe('The quote refunds a different token');
    expect(eth((q) => ((order(q).inputs[0]!.refunds[1]!.currency = OTHER), reseal(q)))).toBe('The quote refunds a different token');
    expect(usdt((q) => ((order(q).inputs[0]!.refunds[0]!.currency = BASE_USDC), reseal(q)))).toBe('The quote refunds a different token');
    expect(eth((q) => ((order(q).inputs[0]!.refunds[0]!.deadline = 1), reseal(q)))).toBe('The quote has expired');
  });

  it('refuses an order that lists a fee of its own', () => {
    const extra = { recipientChainId: 'base', recipient: OTHER, currencyChainId: 'base', currency: BASE_USDC, amount: '1000000' };
    expect(eth((q) => (order(q).fees.push(extra), reseal(q)))).toBe('The quote takes a fee we did not set');
  });

  it('refuses an order that pays out something other than USDC on Base, or does more than pay', () => {
    expect(eth((q) => ((order(q).output.payments[0]!.currency = OTHER), reseal(q)))).toBe('The quote does not pay out USDC');
    expect(eth((q) => ((order(q).output.chainId = 'arbitrum'), reseal(q)))).toBe('The quote pays out on another network');
    expect(eth((q) => ((order(q).output.calls = ['0x1234']), reseal(q)))).toBe('The quote does more than pay you');
    expect(eth((q) => (order(q).output.payments.push({ ...order(q).output.payments[0]! }), reseal(q)))).toBe('The quote does more than pay you');
  });

  it('refuses a minimum far under the estimate, or none', () => {
    expect(eth((q) => ((order(q).output.payments[0]!.minimumAmount = '1'), reseal(q)))).toBe('The quote allows more slippage than asked for');
    expect(eth((q) => ((order(q).output.payments[0]!.minimumAmount = '0'), reseal(q)))).toBe('The quote has unreadable amounts');
    expect(eth((q) => ((order(q).output.payments[0]!.minimumAmount = '99999999999'), reseal(q)))).toBe('The quote has unreadable amounts');
  });

  it('refuses an order for another amount, token or network', () => {
    expect(eth((q) => ((order(q).inputs[0]!.payment.amount = '20000000000000000'), reseal(q)))).toBe('The quote is for something other than what you entered');
    expect(usdt((q) => ((order(q).inputs[0]!.payment.currency = OTHER), reseal(q)))).toBe('USDT cannot be bridged directly. Swap it to ETH or USDC on Arbitrum first');
    expect(relayProblem(load('eth'), BNB, ETH, ETH_AMOUNT, WALLET, FEE, NOW)).toBe('The quote is for another network');
    expect(relayProblem(load('eth'), ETHEREUM, ETH, ETH_AMOUNT, OTHER, FEE, NOW)).toBe('The quote refunds a different wallet');
  });

  it('refuses an expired order', () => {
    expect(relayProblem(load('eth'), ETHEREUM, ETH, ETH_AMOUNT, WALLET, FEE, 1_900_000_000_000)).toBe('The quote has expired');
  });

  it('refuses a fee that is not ours', () => {
    expect(eth((q) => (q.fees!.app!.amount = '20000000000000'))).toBe('The quote takes a fee we did not set');
    expect(eth((q) => (q.fees!.app!.amount = '0'))).toBe('The quote takes a fee we did not set');
    expect(eth((q) => (q.fees!.app!.currency!.address = OTHER))).toBe('The quote takes a fee we did not set');
    expect(relayProblem(load('eth'), ETHEREUM, ETH, ETH_AMOUNT, WALLET, null, NOW)).toBe('The quote takes a fee we did not set');
  });

  const deposit = (q: RelayQuote) => q.steps.find((s) => s.id === 'deposit')!.items[0]!.data;
  it('refuses a deposit to another contract, on another network, or with other steps', () => {
    expect(eth((q) => (deposit(q).to = OTHER))).toBe('The quote sends to an unknown contract');
    expect(eth((q) => (q.protocol!.v2!.paymentDetails!.depository = OTHER))).toBe('The quote sends to an unknown contract');
    expect(eth((q) => (deposit(q).chainId = 56))).toBe('The quote is for another network');
    expect(eth((q) => q.steps.push({ id: 'swap', kind: 'transaction', items: [] }))).toBe('The quote has a step we do not recognise');
    expect(eth((q) => q.steps.push({ id: 'approve', kind: 'transaction', items: [] }))).toBe('The quote has a step we do not recognise');
    expect(usdt((q) => (q.steps[1]!.kind = 'signature'))).toBe('The quote has a step we do not recognise');
    expect(usdt((q) => (q.steps = q.steps.filter((s) => s.id !== 'deposit')))).toBe('The quote has a step we do not recognise');
  });

  it('refuses a deposit that is not for this order, this wallet or this amount', () => {
    const id = load('eth').protocol!.v2!.orderId as `0x${string}`;
    const other = `0x${'ab'.repeat(32)}` as const;
    expect(eth((q) => (deposit(q).data = encodeFunctionData({ abi: DEPOSITORY_ABI, functionName: 'depositNative', args: [WALLET, other] })))).toBe('The transaction is not for the order quoted');
    expect(eth((q) => (deposit(q).data = encodeFunctionData({ abi: DEPOSITORY_ABI, functionName: 'depositNative', args: [OTHER, id] })))).toBe('The transaction deposits for a different wallet');
    expect(eth((q) => (deposit(q).value = '20000000000000000'))).toBe('The transaction spends a different amount of ETH');
    expect(eth((q) => (deposit(q).data = encodeFunctionData({ abi: DEPOSITORY_ABI, functionName: 'depositErc20', args: [WALLET, OTHER, ETH_AMOUNT, id] })))).toBe('The transaction spends ETH you did not enter');
    expect(eth((q) => (deposit(q).data = '0xdeadbeef'))).toBe('The quote is not a bridge we recognise');

    const uid = load('usdt').protocol!.v2!.orderId as `0x${string}`;
    expect(usdt((q) => (deposit(q).value = '1'))).toBe('The transaction spends ETH you did not enter');
    expect(usdt((q) => (deposit(q).data = encodeFunctionData({ abi: DEPOSITORY_ABI, functionName: 'depositErc20', args: [WALLET, OTHER, USDT_AMOUNT, uid] })))).toBe('The transaction spends something other than what you entered');
    expect(usdt((q) => (deposit(q).data = encodeFunctionData({ abi: DEPOSITORY_ABI, functionName: 'depositErc20', args: [WALLET, USDT.address as `0x${string}`, USDT_AMOUNT + 1n, uid] })))).toBe('The transaction spends something other than what you entered');
    expect(usdt((q) => (deposit(q).data = encodeFunctionData({ abi: DEPOSITORY_ABI, functionName: 'depositNative', args: [WALLET, uid] })))).toBe('The transaction spends a different amount of ETH');
  });

  it('refuses a quote with pieces missing', () => {
    expect(eth((q) => delete q.protocol)).toBe('The quote is incomplete');
    expect(eth((q) => (q.requestId = 'abc'))).toBe('The quote is incomplete');
    expect(relayProblem({} as RelayQuote, ETHEREUM, ETH, ETH_AMOUNT, WALLET, FEE, NOW)).toBe('The quote is incomplete');
  });
});

describe('relayDeposit and relayCosts', () => {
  it('reads the deposit and the amounts from the checked order', () => {
    const q = load('eth');
    expect(relayDeposit(q).value).toBe(ETH_AMOUNT);
    expect(relayDeposit(q).data.startsWith('0x49290c1c')).toBe(true);
    const costs = relayCosts(q);
    expect(costs.expected).toBe(BigInt(order(q).output.payments[0]!.expectedAmount));
    expect(costs.minimum).toBe(BigInt(order(q).output.payments[0]!.minimumAmount));
    expect(costs.relayUsd).toBeGreaterThan(0);
    expect(costs.seconds).toBe(1);
  });
  it('shows no dollar figure it was not given', () => {
    const q = load('eth');
    q.fees = {};
    q.details = {};
    expect(relayCosts(q)).toMatchObject({ relayUsd: null, networkUsd: null, seconds: null });
  });
  it('pins the depository Relay lists', () => {
    expect(RELAY_DEPOSITORY).toBe('0x4cd00e387622c35bddb9b4c962c136462338bc31');
  });
});

describe('relayProgress', () => {
  const at = (status: string, refundFailReason?: string) => relayProgress({ status, refundFailReason }, ARBITRUM);
  it('walks through the steps', () => {
    expect(relayProgress(null, ARBITRUM)).toMatchObject({ stepsDone: 1, outcome: 'working' });
    expect(at('waiting')).toMatchObject({ stepsDone: 1, outcome: 'working' });
    expect(at('pending').text).toBe('Crossing from Arbitrum to Base.');
    expect(at('submitted')).toMatchObject({ stepsDone: 2, outcome: 'working' });
    expect(at('success')).toMatchObject({ stepsDone: 4, outcome: 'done' });
  });
  it('keeps waiting through a failure unless the refund failed too', () => {
    expect(at('failure').outcome).toBe('working');
    expect(at('failure', 'NO_REFUND').outcome).toBe('stuck');
    expect(at('failure', 'N/A').outcome).toBe('working');
    expect(at('success', 'N/A').outcome).toBe('done');
    expect(at('refund').outcome).toBe('refunded');
    expect(at('something-new')).toMatchObject({ stepsDone: 1, outcome: 'working' });
  });
});
