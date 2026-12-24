import { describe, expect, it } from 'vitest';
import { encodeFunctionData } from 'viem';
import {
  BASE_USDC, DEFAULT_FEE_BPS, KYBER_NATIVE, KYBER_ROUTER, KYBER_SWAP_ABI, MAX_FEE_BPS, minimumOut, priceVerdict, quoteShortfall, listedPrice, gasReserve, NATIVE_GAS_RESERVE, NATIVE_TOKEN, fromBaseUnits, maxSpend, quoteCosts, quoteProblem, routeUrl, searchTokens, heldTokens, swapFee, toBaseUnits,
  type Quote, type SwapFee, type SwapToken,
} from './swap';

const WALLET = '0x00000000000000000000000000000000000000aa';
const ETH: SwapToken = { address: NATIVE_TOKEN, symbol: 'ETH', name: 'ETH', decimals: 18, verificationStatus: 'verified' };
const WETH: SwapToken = { address: '0x4200000000000000000000000000000000000006', symbol: 'WETH', name: 'Wrapped Ether', decimals: 18, verificationStatus: 'verified' };
const FAKE: SwapToken = { address: '0x1111111111111111111111111111111111111111', symbol: 'WETH', name: 'Wrapped Ether', decimals: 18 };
const USDC: SwapToken = { address: BASE_USDC, symbol: 'USDC', name: 'USD Coin', decimals: 6, verificationStatus: 'verified' };

const OTHER = '0x2222222222222222222222222222222222222222';
const EXECUTOR = '0x8f10b468b06c6fd214b65f87778827f7d113f996';
const FEE: SwapFee = { bps: 25, recipient: '0x00000000000000000000000000000000000000fe' };

interface Call {
  fn: 'swap' | 'swapSimpleMode';
  src: string;
  dst: string;
  receiver: string;
  amount: bigint;
  min: bigint;
  flags: bigint;
  feeReceivers: string[];
  feeAmounts: bigint[];
  permit: string;
}

/** Call data shaped like KyberSwap's, as seen in live quotes. */
const callData = (c: Call): string => {
  const desc = {
    srcToken: c.src, dstToken: c.dst, srcReceivers: [EXECUTOR], srcAmounts: [c.amount], feeReceivers: c.feeReceivers, feeAmounts: c.feeAmounts,
    dstReceiver: c.receiver, amount: c.amount, minReturnAmount: c.min, flags: c.flags, permit: c.permit,
  };
  const args = c.fn === 'swap' ? [{ callTarget: EXECUTOR, approveTarget: NATIVE_TOKEN, targetData: '0x01', desc, clientData: '0x' }] : [EXECUTOR, desc, '0x01', '0x'];
  return encodeFunctionData({ abi: KYBER_SWAP_ABI, functionName: c.fn, args } as never);
};

const quote = (token: SwapToken, amount: bigint, change: (q: Quote, call: Call) => void = () => {}, fee: SwapFee | null = null): Quote => {
  const call: Call = {
    fn: 'swap', src: token.address === NATIVE_TOKEN ? KYBER_NATIVE : token.address, dst: BASE_USDC, receiver: WALLET, amount, min: 1_467_728n,
    flags: fee ? 0x2c0n : 0x200n, feeReceivers: fee ? [fee.recipient] : [], feeAmounts: fee ? [BigInt(fee.bps)] : [], permit: '0x',
  };
  const q: Quote = {
    amountIn: amount.toString(), amountOut: '1475104', gasUsd: '0.0041', exchanges: ['aerodrome-cl', 'uniswap-v4'],
    routerAddress: KYBER_ROUTER, data: '', transactionValue: token.address === NATIVE_TOKEN ? amount.toString() : '0',
  };
  change(q, call);
  if (q.data === '') q.data = callData(call);
  return q;
};

describe('amounts', () => {
  it('converts typed amounts by the token decimals', () => {
    expect(toBaseUnits('1.5', 18)).toBe(1_500_000_000_000_000_000n);
    expect(toBaseUnits('1,000.25', 6)).toBe(1_000_250_000n);
    expect(toBaseUnits('.5', 6)).toBe(500_000n);
  });
  it('refuses what is not a positive amount the token can represent', () => {
    for (const bad of ['', '0', '0.0', '-1', '1e5', 'abc', '.', '1.2.3']) expect(toBaseUnits(bad, 18)).toBeNull();
    expect(toBaseUnits('0.0000001', 6)).toBeNull();
  });
  it('formats without trailing zeros', () => {
    expect(fromBaseUnits(1_500_000_000_000_000_000n, 18)).toBe('1.5');
    expect(fromBaseUnits(1_467_728n, 6, 2)).toBe('1.46');
    expect(fromBaseUnits(2_000_000n, 6)).toBe('2');
  });
  it('keeps some ETH back for gas but spends a whole token balance', () => {
    expect(maxSpend(WETH, 10n)).toBe(10n);
    expect(maxSpend(ETH, NATIVE_GAS_RESERVE + 7n)).toBe(7n);
    expect(maxSpend(ETH, NATIVE_GAS_RESERVE - 1n)).toBe(0n);
  });
  it('keeps back more of the coin on networks where a transaction costs more', () => {
    const ETHER = 10n ** 18n;
    // Base, as before.
    expect(gasReserve(8453)).toBe(NATIVE_GAS_RESERVE);
    expect(maxSpend(ETH, ETHER, 8453)).toBe(ETHER - NATIVE_GAS_RESERVE);
    // Ethereum: 0.005 ETH. Arbitrum: 0.0005 ETH. BNB Chain: 0.002 BNB.
    expect(maxSpend(ETH, ETHER, 1)).toBe(ETHER - 5_000_000_000_000_000n);
    expect(maxSpend(ETH, ETHER, 42161)).toBe(ETHER - 500_000_000_000_000n);
    expect(maxSpend(ETH, ETHER, 56)).toBe(ETHER - 2_000_000_000_000_000n);
    // The Base-sized reserve is far too little on Ethereum, so a balance that small leaves nothing to send.
    expect(maxSpend(ETH, NATIVE_GAS_RESERVE + 7n, 1)).toBe(0n);
    // A network with no figure of its own gets the largest one, never the smallest.
    expect(gasReserve(999)).toBe(gasReserve(1));
    // A token is never held back, whatever the network.
    expect(maxSpend(WETH, 10n, 1)).toBe(10n);
  });
});

describe('searchTokens', () => {
  const all = [ETH, USDC, WETH, FAKE];
  it('never offers USDC, and lists verified tokens when nothing is typed', () => {
    expect(searchTokens(all, '')).toEqual([ETH, WETH]);
    expect(searchTokens(all, 'usdc')).toEqual([]);
  });
  it('puts an exact symbol first', () => {
    expect(searchTokens(all, 'eth')).toEqual([ETH, WETH]);
    expect(searchTokens(all, 'weth')).toEqual([WETH]);
  });
  it('finds an unverified token only by its full address', () => {
    expect(searchTokens(all, 'wrapped')).toEqual([WETH]);
    expect(searchTokens(all, FAKE.address.toUpperCase().replace('0X', '0x'))).toEqual([FAKE]);
  });
});

describe('heldTokens', () => {
  const DAI: SwapToken = { address: '0x3333333333333333333333333333333333333333', symbol: 'DAI', name: 'Dai', decimals: 18, verificationStatus: 'verified', priceUSD: '1' };
  const ODD: SwapToken = { address: '0x4444444444444444444444444444444444444444', symbol: 'ODD', name: 'Odd', decimals: 18, verificationStatus: 'verified' };
  const eth = { ...ETH, priceUSD: '3000' };
  const all = [DAI, ODD, USDC, eth, WETH];
  const held = new Map<string, bigint>([
    [DAI.address, 5n * 10n ** 18n],
    [ODD.address, 10n ** 18n],
    [USDC.address.toLowerCase(), 10n ** 6n],
    [NATIVE_TOKEN, 10n ** 16n],
    [WETH.address, 0n],
  ]);
  it('lists what the wallet holds, most valuable first, with unpriced tokens last and never USDC', () => {
    expect(heldTokens(all, held).map((h) => [h.token.symbol, h.balance])).toEqual([['ETH', 10n ** 16n], ['DAI', 5n * 10n ** 18n], ['ODD', 10n ** 18n]]);
  });
  it('is empty for an empty wallet and keeps to the limit', () => {
    expect(heldTokens(all, new Map())).toEqual([]);
    expect(heldTokens(all, held, 1).map((h) => h.token.symbol)).toEqual(['ETH']);
  });
});

describe('routeUrl', () => {
  it('asks for USDC, naming ETH the way the service does', () => {
    const u = new URL(routeUrl(WETH, 5n, null));
    expect(u.origin + u.pathname).toBe('https://aggregator-api.kyberswap.com/base/api/v1/routes');
    expect(Object.fromEntries(u.searchParams)).toEqual({ tokenIn: WETH.address, tokenOut: BASE_USDC, amountIn: '5' });
    expect(new URL(routeUrl(ETH, 5n, null)).searchParams.get('tokenIn')).toBe(KYBER_NATIVE);
  });
  it('asks for the fee to come out of the USDC as a share', () => {
    expect(Object.fromEntries(new URL(routeUrl(WETH, 5n, FEE)).searchParams)).toMatchObject({ feeAmount: '25', isInBps: 'true', chargeFeeBy: 'currency_out', feeReceiver: FEE.recipient });
  });
});

describe('swapFee', () => {
  it('charges 0.1% unless told otherwise, and nothing without a wallet to pay', () => {
    expect(DEFAULT_FEE_BPS).toBe(10);
    expect(swapFee(String(DEFAULT_FEE_BPS), undefined)).toBeNull();
  });
  it('needs both a whole share within the cap and a wallet', () => {
    expect(swapFee('25', FEE.recipient)).toEqual(FEE);
    expect(swapFee(String(MAX_FEE_BPS), FEE.recipient)?.bps).toBe(MAX_FEE_BPS);
    for (const [bps, to] of [[undefined, FEE.recipient], ['25', undefined], ['', ''], ['0', FEE.recipient], [String(MAX_FEE_BPS + 1), FEE.recipient], ['2.5', FEE.recipient], ['-5', FEE.recipient], ['25', '0x1234'], ['25', 'someone.eth']] as const) {
      expect(swapFee(bps, to)).toBeNull();
    }
  });
});

describe('quoteProblem', () => {
  const amount = 1_000_000_000_000_000n;
  it('accepts the swap that was asked for, in a token or in ETH', () => {
    expect(quoteProblem(quote(WETH, amount), WETH, amount, WALLET, null)).toBeNull();
    expect(quoteProblem(quote(ETH, amount), ETH, amount, WALLET.toUpperCase().replace('0X', '0x'), null)).toBeNull();
    expect(quoteProblem(quote(WETH, amount, (_q, c) => (c.fn = 'swapSimpleMode')), WETH, amount, WALLET, null)).toBeNull();
  });
  it('reads the guaranteed minimum out of the transaction', () => {
    expect(minimumOut(quote(WETH, amount))).toBe(1_467_728n);
    expect(minimumOut({ ...quote(WETH, amount), data: '0x' })).toBe(0n);
  });

  const tampered: [string, (q: Quote, call: Call) => void][] = [
    ['is sent to another contract', (q) => (q.routerAddress = OTHER)],
    ['is for a larger amount', (q) => (q.amountIn = (amount * 2n).toString())],
    ['attaches ETH to a token swap', (q) => (q.transactionValue = '1')],
    ['has no call data', (q) => (q.data = '0x')],
    ['has call data that is not text', (q) => (q.data = undefined as unknown as string)],
    ['calls something that is not a swap', (q) => (q.data = '0xa9059cbb' + '00'.repeat(64))],
    ['uses the general-purpose entry point', (q, c) => (q.data = `0x59e50fed${callData(c).slice(10)}`)],
    ['pays another wallet', (_q, c) => (c.receiver = OTHER)],
    ['pays whoever sends it instead of a named wallet', (_q, c) => (c.receiver = NATIVE_TOKEN)],
    ['spends another token', (_q, c) => (c.src = OTHER)],
    ['spends more than was entered', (_q, c) => (c.amount = amount * 2n)],
    ['pays out another token', (_q, c) => (c.dst = OTHER)],
    ['pays out ETH', (_q, c) => (c.dst = KYBER_NATIVE)],
    ['guarantees almost nothing', (_q, c) => (c.min = 1n)],
    ['guarantees nothing', (_q, c) => (c.min = 0n)],
    ['allows more slippage than asked for', (_q, c) => (c.min = 1_000_000n)],
    ['has a minimum above the estimate', (_q, c) => (c.min = 9_999_999_999n)],
    ['allows a partial fill', (_q, c) => (c.flags |= 0x01n)],
    ['allows extra ETH to be attached', (_q, c) => (c.flags |= 0x02n)],
    ['carries a spending permit', (_q, c) => (c.permit = '0x1234')],
    ['takes a fee when none is set', (_q, c) => ((c.feeReceivers = [OTHER]), (c.feeAmounts = [25n]), (c.flags = 0x2c0n))],
    ['has mismatched fee lists', (_q, c) => (c.feeReceivers = [OTHER])],
    ['has unreadable amounts', (q) => (q.amountOut = 'lots')],
    ['has an unreadable ETH value', (q) => (q.transactionValue = 'some')],
  ];
  it.each(tampered)('refuses a quote that %s', (_name, change) => {
    expect(quoteProblem(quote(WETH, amount, change), WETH, amount, WALLET, null)).toEqual(expect.any(String));
  });

  it('accepts exactly the fee this site is set to take', () => {
    expect(quoteProblem(quote(WETH, amount, undefined, FEE), WETH, amount, WALLET, FEE)).toBeNull();
  });
  const feeTampered: [string, (q: Quote, call: Call) => void][] = [
    ['pays the fee to another wallet', (_q, c) => (c.feeReceivers = [OTHER])],
    ['takes a larger share', (_q, c) => (c.feeAmounts = [500n])],
    ['pays a second fee', (_q, c) => (c.feeReceivers.push(OTHER), c.feeAmounts.push(25n))],
    ['takes the fee from the wallet instead of from the USDC', (_q, c) => (c.flags = 0x280n)],
    ['takes the fee as a fixed amount, not a share', (_q, c) => (c.flags = 0x240n)],
    ['leaves the fee out', (_q, c) => ((c.feeReceivers = []), (c.feeAmounts = []))],
  ];
  it.each(feeTampered)('refuses a quote that %s', (_name, change) => {
    expect(quoteProblem(quote(WETH, amount, change, FEE), WETH, amount, WALLET, FEE)).toEqual(expect.any(String));
  });
  it('refuses an ETH swap whose value is not the amount, and a missing quote', () => {
    expect(quoteProblem(quote(ETH, amount, (q) => (q.transactionValue = '2')), ETH, amount, WALLET, null)).toEqual(expect.any(String));
    expect(quoteProblem(null as unknown as Quote, ETH, amount, WALLET, null)).toEqual(expect.any(String));
  });
});

describe('quoteCosts', () => {
  it('reports the network fee, and no fee of ours unless one is set', () => {
    expect(quoteCosts(quote(WETH, 1n), null)).toEqual({ feeUsdc: 0n, networkUsd: 0.0041 });
  });
  it('works our share back from the amount left after it', () => {
    // 0.25% of what was swapped for, where 1,475,104 is the 99.75% that remains.
    expect(quoteCosts(quote(WETH, 1n), FEE).feeUsdc).toBe(3_697n);
  });
});

describe('quoteShortfall', () => {
  const priced: SwapToken = { ...WETH, priceUSD: '1500' };
  it('is the percentage the swap pays below the listed price', () => {
    // 0.001 WETH at $1,500 is $1.50; the quote pays about $1.475.
    expect(quoteShortfall(quote(priced, 10n ** 15n), priced, 10n ** 15n)).toBeCloseTo(1.66, 1);
    expect(quoteShortfall(quote(priced, 10n ** 16n), priced, 10n ** 16n)).toBeCloseTo(90.17, 1);
  });
  it('is unknown without a listed price', () => {
    expect(quoteShortfall(quote(WETH, 10n ** 15n), WETH, 10n ** 15n)).toBeNull();
  });
  it('gives a verdict that never treats an unknown price as a good one', () => {
    expect(priceVerdict(quote(priced, 10n ** 15n), priced, 10n ** 15n)).toBe('ok');
    expect(priceVerdict(quote(priced, 105n * 10n ** 13n), priced, 105n * 10n ** 13n)).toBe('warn');
    expect(priceVerdict(quote(priced, 10n ** 16n), priced, 10n ** 16n)).toBe('refuse');
    expect(priceVerdict(quote(WETH, 10n ** 15n), WETH, 10n ** 15n)).toBe('unknown');
    expect(priceVerdict(quote(priced, 10n ** 15n), { ...priced, priceUSD: 'NaN' }, 10n ** 15n)).toBe('unknown');
  });
  it('never takes zero, a negative or anything that is not a plain number for a listed price', () => {
    for (const bad of ['0', '0.0', '-1500', '', ' ', 'abc', 'Infinity', '0x5dc', '1500abc', '1,500', null, 0, -1, NaN, Infinity, true, {}]) {
      const token = { ...priced, priceUSD: bad as unknown as string };
      expect(listedPrice(token), String(bad)).toBeNull();
      expect(quoteShortfall(quote(priced, 10n ** 15n), token, 10n ** 15n), String(bad)).toBeNull();
      expect(priceVerdict(quote(priced, 10n ** 15n), token, 10n ** 15n), String(bad)).toBe('unknown');
    }
    expect(listedPrice(WETH)).toBeNull();
    expect(listedPrice(priced)).toBe(1500);
    expect(listedPrice({ ...priced, priceUSD: '0.00000123' })).toBe(0.00000123);
    expect(listedPrice({ ...priced, priceUSD: '1.23e-6' })).toBe(0.00000123);
    expect(listedPrice({ ...priced, priceUSD: 1500 as unknown as string })).toBe(1500);
  });
});
