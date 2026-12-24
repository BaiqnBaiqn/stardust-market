import { describe, expect, it } from 'vitest';
import { approvalSteps } from './approve';

describe('approvalSteps', () => {
  it('asks for nothing when the allowance already covers the amount', () => {
    expect(approvalSteps(100n, 100n, false)).toEqual([]);
    expect(approvalSteps(150n, 100n, true)).toEqual([]);
  });
  it('approves exactly the amount from nothing, or when the token accepts a change', () => {
    expect(approvalSteps(0n, 100n, false)).toEqual([100n]);
    expect(approvalSteps(50n, 100n, false)).toEqual([100n]);
  });
  it('clears a smaller allowance first when the token refuses to change it, as Ethereum USDT does', () => {
    expect(approvalSteps(50n, 100n, true)).toEqual([0n, 100n]);
  });
  it('never clears an allowance that is already nothing', () => {
    expect(approvalSteps(0n, 100n, true)).toEqual([100n]);
  });
});
