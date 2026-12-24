/**
 * The server's view of the StardustVault contract: a mirror of each user's on-chain balance,
 * the holds placed against it, and the operator's two powers (co-signing fast withdrawals and
 * recording trades).
 *
 *   vault_micro  mirrors balances[user] on-chain
 *   hold_micro   what the server has promised elsewhere: open bids, unsettled fills, and
 *                fast withdrawals that have been signed but not yet seen on-chain
 */
import { randomBytes, randomUUID } from 'node:crypto';
import {
  BaseError,
  ContractFunctionRevertedError,
  createPublicClient,
  createWalletClient,
  defineChain,
  http,
  parseEventLogs,
  type Hex,
  type PublicClient,
  type WalletClient,
} from 'viem';
import { privateKeyToAccount, type PrivateKeyAccount } from 'viem/accounts';
import { vaultAbi, vaultDomain, WITHDRAW_TYPES, type Bid } from '@sm/core';
import type { Db, Tx } from '../db/client';
import { halt } from '../halts';

/** Most blocks asked for in one log query, unless the Vault is told otherwise. Hosted nodes refuse wide ranges. */
const DEFAULT_LOG_CHUNK = 1_000;
/**
 * Blocks to wait before trusting an event or a receipt, unless the Vault is told otherwise. Deep
 * enough that a provider serving slightly stale data, or a shallow reorg, cannot mislead us.
 */
// About six seconds on Base, which makes a block every 0.2 seconds.
const DEFAULT_CONFIRMATIONS = 30;
const WITHDRAWAL_TTL_S = 600;
/** Keep the hold this long past the signature's deadline, in case our clock is ahead of the chain's. */
const WITHDRAWAL_RELEASE_MARGIN_MS = 120_000;

export interface VaultEvents {
  onDeposited(user: string, amount: bigint): Promise<void>;
  onWithdrawn(user: string, amount: bigint): Promise<void>;
  onWithdrawRequested(user: string, amount: bigint, readyAt: bigint): Promise<void>;
  /** The buyer cancelled a bid in the contract: nothing more can settle against it. */
  onBidCancelled?(digest: string, buyer: string): Promise<void>;
}

export interface TradeArgs {
  id: Hex;
  bid: Bid;
  sig: Hex;
  seller: Hex;
  msd: bigint;
  priceMicro: bigint;
  /** Unix seconds. */
  deadline: bigint;
}

export interface SettledTrade {
  txHash: Hex;
  cost: bigint;
  fee: bigint;
  paidDirect: boolean;
}

export class InsufficientUsdc extends Error {
  constructor(address: string, micro: bigint) {
    super(`Insufficient available USDC for ${address}: needs ${micro}`);
    this.name = 'InsufficientUsdc';
  }
}

/** The contract rejected a settlement. `reason` is the contract's error name when known. */
export class SettleReverted extends Error {
  constructor(public readonly reason: string) {
    super(`Settlement reverted: ${reason}`);
    this.name = 'SettleReverted';
  }
}

export async function availableUsdc(tx: Tx, address: string): Promise<bigint> {
  const rows = await tx.query<{ available: string }>(
    'select vault_micro - hold_micro as available from usdc_accounts where address = $1',
    [address],
  );
  return BigInt(rows[0]?.available ?? 0);
}

/**
 * Reserves `micro` of the user's vault balance. Throws InsufficientUsdc if it is not available.
 * Nothing new may be held while the user has a slow withdrawal pending: once its delay passes
 * they can pull the funds without us, so those funds cannot back a trade. Nothing may be held
 * at all against a frozen account, whose mirrored balance is known to be wrong.
 */
export async function holdUsdc(
  tx: Tx,
  address: string,
  micro: bigint,
  opts: { /** Only for topping up a fill that has already matched. */ allowPendingWithdrawal?: boolean } = {},
): Promise<void> {
  if (micro <= 0n) throw new Error('Amount must be positive');
  const rows = await tx.query(
    `update usdc_accounts set hold_micro = hold_micro + $2
     where address = $1 and vault_micro - hold_micro >= $2 and not frozen and (not withdraw_pending or $3) returning address`,
    [address, micro, !!opts.allowPendingWithdrawal],
  );
  if (rows.length !== 1) throw new InsufficientUsdc(address, micro);
}

export async function releaseUsdc(tx: Tx, address: string, micro: bigint): Promise<void> {
  if (micro <= 0n) return;
  const rows = await tx.query(
    `update usdc_accounts set hold_micro = hold_micro - $2 where address = $1 and hold_micro >= $2 returning address`,
    [address, micro],
  );
  if (rows.length !== 1) throw new Error(`USDC hold of ${address} is below ${micro}; mirror is inconsistent`);
}

async function addVault(tx: Tx, address: string, micro: bigint): Promise<void> {
  await tx.query(
    `insert into usdc_accounts (address, vault_micro) values ($1, $2)
     on conflict (address) do update set vault_micro = usdc_accounts.vault_micro + $2`,
    [address, micro],
  );
}

/** The books cannot take a settlement that the contract has already recorded. */
export class SettlementDoesNotFit extends Error {
  constructor(buyer: string, cost: bigint) {
    super(`USDC mirror of ${buyer} cannot absorb a settlement of ${cost}`);
    this.name = 'SettlementDoesNotFit';
  }
}

/** Applies a settlement to the mirror: the buyer's balance and hold both fall by the cost. */
export async function applySettlement(tx: Tx, buyer: string, seller: string, cost: bigint, sellerCredit: bigint): Promise<void> {
  const rows = await tx.query(
    `update usdc_accounts set vault_micro = vault_micro - $2, hold_micro = hold_micro - $2
     where address = $1 and vault_micro >= $2 and hold_micro >= $2 returning address`,
    [buyer, cost],
  );
  if (rows.length !== 1) throw new SettlementDoesNotFit(buyer, cost);
  if (sellerCredit > 0n) await addVault(tx, seller, sellerCredit);
}

export interface IssuedWithdrawal {
  amount: bigint;
  nonce: bigint;
  deadline: bigint;
  sig: Hex;
}

/**
 * Co-signs an immediate withdrawal. The amount is held until the withdrawal is seen on-chain
 * or its signature has expired, so it cannot also back a bid.
 */
export async function issueWithdrawal(db: Db, vault: Vault, address: string, amount: bigint, now: Date): Promise<IssuedWithdrawal> {
  const nonce = BigInt(`0x${randomBytes(16).toString('hex')}`);
  const deadlineDate = new Date(now.getTime() + WITHDRAWAL_TTL_S * 1000);
  const deadline = BigInt(Math.floor(deadlineDate.getTime() / 1000));
  await db.tx(async (tx) => {
    await holdUsdc(tx, address, amount);
    await tx.query(
      `insert into usdc_withdrawals (id, address, amount_micro, nonce, deadline, created_at) values ($1, $2, $3, $4, $5, $6)`,
      [randomUUID(), address, amount, nonce, deadlineDate, now],
    );
  });
  const sig = await vault.signWithdrawal(address, amount, nonce, deadline);
  return { amount, nonce, deadline, sig };
}

export class Vault {
  readonly address: Hex;
  readonly chainId: number;
  readonly operator: PrivateKeyAccount;
  private readonly publicClient: PublicClient;
  private readonly walletClient: WalletClient;
  private readonly confirmations: bigint;
  private readonly startBlock?: bigint;
  private readonly logChunk: bigint;

  constructor(opts: {
    rpcUrl: string;
    address: Hex;
    operatorKey: Hex;
    chainId: number;
    /** Blocks to wait before mirroring an event. */
    confirmations?: number;
    /** Where to start mirroring on first run. Defaults to the current head. */
    startBlock?: bigint;
    /** Most blocks to ask for in one log query. Must not exceed what the node allows. */
    logChunk?: number;
  }) {
    this.address = opts.address;
    this.chainId = opts.chainId;
    this.operator = privateKeyToAccount(opts.operatorKey);
    this.confirmations = BigInt(opts.confirmations ?? DEFAULT_CONFIRMATIONS);
    this.startBlock = opts.startBlock;
    this.logChunk = BigInt(opts.logChunk ?? DEFAULT_LOG_CHUNK);
    if (this.logChunk < 1n) throw new Error('logChunk must be at least 1');
    const chain = defineChain({
      id: opts.chainId,
      name: `chain-${opts.chainId}`,
      nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 },
      rpcUrls: { default: { http: [opts.rpcUrl] } },
    });
    const transport = http(opts.rpcUrl);
    this.publicClient = createPublicClient({ chain, transport, pollingInterval: 250 }) as PublicClient;
    this.walletClient = createWalletClient({ chain, transport, account: this.operator }) as WalletClient;
  }

  /** The user's balance in the contract, as of `blockNumber` if given, else the node's tip. */
  balanceOf(user: string, blockNumber?: bigint): Promise<bigint> {
    return this.publicClient.readContract({
      address: this.address, abi: vaultAbi, functionName: 'balances', args: [user as Hex], ...(blockNumber === undefined ? {} : { blockNumber }),
    });
  }

  /** The sum of every user's balance in the contract as of `blockNumber`. */
  totalBalances(blockNumber: bigint): Promise<bigint> {
    return this.publicClient.readContract({ address: this.address, abi: vaultAbi, functionName: 'totalBalances', blockNumber });
  }

  /** The operator wallet's ETH, in wei. It pays the gas for every settlement. */
  operatorEthBalance(): Promise<bigint> {
    return this.publicClient.getBalance({ address: this.operator.address });
  }

  /** Timestamp of the given block, in unix seconds. */
  async blockTime(blockNumber: bigint): Promise<bigint> {
    return (await this.publicClient.getBlock({ blockNumber })).timestamp;
  }

  /** Timestamp of the latest block, in unix seconds. The contract's deadlines use this clock. */
  async chainTime(): Promise<bigint> {
    return (await this.publicClient.getBlock({ blockTag: 'latest' })).timestamp;
  }

  // Both are read as of the block the mirror is being brought to, never an older one: a hosted
  // node keeps contract state for recent blocks only, and refuses to answer about the rest.
  private withdrawNonceUsed(user: string, nonce: bigint, blockNumber: bigint): Promise<boolean> {
    return this.publicClient.readContract({
      address: this.address, abi: vaultAbi, functionName: 'withdrawNonceUsed', args: [user as Hex, nonce], blockNumber,
    });
  }

  private async hasPendingSlowWithdrawal(user: string, blockNumber: bigint): Promise<boolean> {
    const [amount] = await this.publicClient.readContract({
      address: this.address, abi: vaultAbi, functionName: 'pendingWithdrawal', args: [user as Hex], blockNumber,
    });
    return amount > 0n;
  }

  /** Number and timestamp of the latest block. Read once and pin later reads to `number`. */
  async head(): Promise<{ number: bigint; timestamp: bigint }> {
    const block = await this.publicClient.getBlock({ blockTag: 'latest' });
    return { number: block.number, timestamp: block.timestamp };
  }

  /** Whether the trade id is recorded, as of `blockNumber` if given, else the node's tip. */
  tradeUsed(id: Hex, blockNumber?: bigint): Promise<boolean> {
    return this.publicClient.readContract({
      address: this.address, abi: vaultAbi, functionName: 'tradeUsed', args: [id], ...(blockNumber === undefined ? {} : { blockNumber }),
    });
  }

  /** How much of a bid the contract counts as filled; a cancelled bid reads as fully filled. */
  filledMsd(digest: Hex): Promise<bigint> {
    return this.publicClient.readContract({ address: this.address, abi: vaultAbi, functionName: 'filledMsd', args: [digest] });
  }

  signWithdrawal(user: string, amount: bigint, nonce: bigint, deadline: bigint): Promise<Hex> {
    return this.operator.signTypedData({
      domain: vaultDomain(this.chainId, this.address),
      types: WITHDRAW_TYPES,
      primaryType: 'Withdraw',
      message: { user: user as Hex, amount, nonce, deadline },
    });
  }

  /**
   * Mirrors Deposited / Withdrawn / WithdrawRequested events since the last processed block,
   * and reports bids cancelled in the contract.
   * Each chunk's balance changes and the block cursor commit together, so a crash cannot
   * apply an event twice. Handlers run after the commit and must be idempotent.
   *
   * A withdrawal that does not fit the books (more than we thought the user had) freezes that
   * account and halts trading. It is never absorbed quietly.
   */
  async syncEvents(db: Db, handlers: VaultEvents): Promise<void> {
    const head = (await this.publicClient.getBlockNumber({ cacheTime: 0 })) - this.confirmations;
    const stored = await db.query<{ value: string }>(`select value from kv where key = 'vault_block'`);
    let from: bigint;
    if (stored[0]) from = BigInt(stored[0].value) + 1n;
    else from = this.startBlock ?? head + 1n;

    if (!stored[0] && from > head) {
      await this.saveCursor(db, head);
      return;
    }

    // Users with a withdrawal mirrored since their holds and pending flag were last settled
    // against the contract. Kept in the database so a pass that fails part-way loses none.
    const saved = await db.query<{ value: string[] }>(`select value from kv where key = $1`, [UNSETTLED_KEY]);
    const unsettled = new Set<string>(saved[0]?.value ?? []);

    while (from <= head) {
      const to = from + this.logChunk - 1n < head ? from + this.logChunk - 1n : head;
      const raw = await this.publicClient.getLogs({ address: this.address, fromBlock: from, toBlock: to });
      const logs = parseEventLogs({ abi: vaultAbi, logs: raw, eventName: ['Deposited', 'Withdrawn', 'WithdrawRequested', 'BidCancelled'] });
      const after: (() => Promise<void>)[] = [];
      const problems: string[] = [];

      await db.tx(async (tx) => {
        for (const log of logs) {
          if (log.eventName === 'BidCancelled') {
            // Changes no balance. If the process stops before the handler runs, the bid stays on
            // the book and a fill against it is refused by the contract (Overfill) and reversed.
            const { digest, buyer } = log.args;
            after.push(async () => handlers.onBidCancelled?.(digest.toLowerCase(), buyer.toLowerCase()));
            continue;
          }
          const user = log.args.user.toLowerCase();
          if (log.eventName === 'Deposited') {
            await addVault(tx, user, log.args.amount);
            after.push(() => handlers.onDeposited(user, log.args.amount));
          } else if (log.eventName === 'Withdrawn') {
            const problem = await this.applyWithdrawn(tx, user, log.args.amount, log.blockNumber);
            if (problem) problems.push(problem);
            unsettled.add(user);
            after.push(() => handlers.onWithdrawn(user, log.args.amount));
          } else {
            // While a slow withdrawal is pending the user could pull funds out from under a
            // match, so they may not hold bids until it is executed.
            await tx.query(
              `insert into usdc_accounts (address, withdraw_pending) values ($1, true)
               on conflict (address) do update set withdraw_pending = true`,
              [user],
            );
            const { amount, readyAt } = log.args;
            after.push(() => handlers.onWithdrawRequested(user, amount, readyAt));
          }
        }
        if (to === head) {
          // The mirror now stands at `head`, so the contract's state at `head` describes exactly
          // the events mirrored so far. Settling any earlier would free the hold of a withdrawal
          // the contract has paid but the books have not yet taken off the balance.
          for (const user of unsettled) problems.push(...(await this.settleWithdrawals(tx, user, head)));
          await tx.query(`delete from kv where key = $1`, [UNSETTLED_KEY]);
        } else if (unsettled.size > 0) {
          await tx.query(
            `insert into kv (key, value) values ($1, $2::jsonb) on conflict (key) do update set value = $2::jsonb`,
            [UNSETTLED_KEY, JSON.stringify([...unsettled])],
          );
        }
        await tx.query(
          `insert into kv (key, value) values ('vault_block', $1::jsonb) on conflict (key) do update set value = $1::jsonb`,
          [JSON.stringify(to.toString())],
        );
      });
      for (const problem of problems) {
        console.error(`[vault] ${problem}`);
        await halt(db, problem);
      }
      for (const run of after) await run();
      from = to + 1n;
    }
  }

  private async saveCursor(db: Db, block: bigint): Promise<void> {
    await db.query(
      `insert into kv (key, value) values ('vault_block', $1::jsonb) on conflict (key) do update set value = $1::jsonb`,
      [JSON.stringify(block.toString())],
    );
  }

  /**
   * Takes a withdrawal off the mirrored balance. The contract only pays what it holds for the
   * user, so one larger than the mirror means the mirror is wrong. The balance cannot go below
   * zero, so it is set to zero, the account is frozen until the owner resyncs it, and the
   * problem is returned for the caller to halt on.
   */
  private async applyWithdrawn(tx: Tx, user: string, amount: bigint, blockNumber: bigint): Promise<string | undefined> {
    if (amount === 0n) return undefined;
    const debited = await tx.query(
      `update usdc_accounts set vault_micro = vault_micro - $2 where address = $1 and vault_micro >= $2 returning address`,
      [user, amount],
    );
    if (debited.length === 1) return undefined;
    const before = await tx.query<{ vault_micro: string }>(`select vault_micro from usdc_accounts where address = $1`, [user]);
    await tx.query(
      `insert into usdc_accounts (address, vault_micro, frozen) values ($1, 0, true)
       on conflict (address) do update set vault_micro = 0, frozen = true`,
      [user],
    );
    return `The vault paid ${user} ${amount} micro-USDC in block ${blockNumber} but the books held ${before[0]?.vault_micro ?? 0} for them; account frozen, needs 'admin usdc resync'`;
  }

  /**
   * Brings a user's withdrawal holds and pending flag in line with the contract as of `block`,
   * which must be the block the mirror stands at. Returns anything that did not add up.
   */
  private async settleWithdrawals(tx: Tx, user: string, block: bigint): Promise<string[]> {
    const problems: string[] = [];
    // Release the hold of a fast withdrawal only once its own nonce is used on-chain. Matching
    // by amount would let an unrelated slow withdrawal free a hold whose signature still works.
    const issued = await tx.query<{ id: string; nonce: string; amount_micro: string }>(
      `select id, nonce, amount_micro from usdc_withdrawals where address = $1 and status = 'issued' for update`,
      [user],
    );
    for (const w of issued) {
      if (!(await this.withdrawNonceUsed(user, BigInt(w.nonce), block))) continue;
      await tx.query(`update usdc_withdrawals set status = 'done' where id = $1`, [w.id]);
      const released = await tx.query(
        `update usdc_accounts set hold_micro = hold_micro - $2 where address = $1 and hold_micro >= $2 returning address`,
        [user, BigInt(w.amount_micro)],
      );
      if (released.length === 1) continue;
      // Releasing what is left would also free whatever else that hold is backing.
      await tx.query(`update usdc_accounts set frozen = true where address = $1`, [user]);
      problems.push(`The USDC hold of ${user} is below their withdrawal of ${w.amount_micro} that the vault has paid; nothing released, account frozen, needs 'admin usdc resync'`);
    }
    if (!(await this.hasPendingSlowWithdrawal(user, block))) {
      await tx.query(`update usdc_accounts set withdraw_pending = false where address = $1`, [user]);
    }
    return problems;
  }

  /**
   * Owner action for a frozen account: resets the mirrored balance to the on-chain balance and
   * unfreezes it.
   *
   * The balance is read at the block the event mirror has reached, not the chain tip, inside
   * the transaction that locks the cursor. Reading the tip would count a deposit that the
   * mirror then counts again when it reaches that block. Settlements are applied to the mirror
   * ahead of the cursor, so the resync is refused while the user has a fill in flight or one
   * settled moments ago.
   */
  async resyncUser(db: Db, user: string): Promise<bigint> {
    return db.tx(async (tx) => {
      const cursor = await tx.query<{ value: string }>(`select value from kv where key = 'vault_block' for update`);
      if (!cursor[0]) throw new Error('The event mirror has not started; nothing to resync against');
      const busy = await tx.query(
        `select 1 from fills where (buyer = $1 or seller = $1)
           and (status = 'matched' or (status = 'settled' and created_at > now() - interval '15 minutes'))`,
        [user],
      );
      if (busy.length > 0) throw new Error(`${user} has a fill in flight or just settled; resync once it is at least 15 minutes old`);
      const balance = await this.publicClient.readContract({
        address: this.address, abi: vaultAbi, functionName: 'balances', args: [user as Hex], blockNumber: BigInt(cursor[0].value),
      });
      await tx.query(
        `insert into usdc_accounts (address, vault_micro) values ($1, $2)
         on conflict (address) do update set vault_micro = $2, frozen = false`,
        [user, balance],
      );
      return balance;
    });
  }

  /**
   * Releases the hold of signed withdrawals whose signature can no longer be used.
   *
   * Two things must both be true. Our clock is past the deadline, with a margin. And the event
   * mirror has reached a block whose own timestamp is past the deadline: the contract refuses the
   * signature from that block on, and every block up to it has been mirrored, so if the
   * withdrawal was made its amount is already off the balance. Going by our clock alone, a mirror
   * that had fallen behind would free the hold of a withdrawal the contract had paid before the
   * books had taken it off the balance, and the same USDC could back a bid.
   */
  async expireWithdrawals(db: Db, now: Date): Promise<void> {
    const cutoff = new Date(now.getTime() - WITHDRAWAL_RELEASE_MARGIN_MS);
    const due = await db.query(`select 1 from usdc_withdrawals where status = 'issued' and deadline < $1 limit 1`, [cutoff]);
    if (due.length === 0) return;
    // The cursor only moves forward, so what was mirrored when it was read stays mirrored.
    const cursor = await db.query<{ value: string }>(`select value from kv where key = 'vault_block'`);
    if (!cursor[0]) return;
    const mirroredTo = new Date(Number(await this.blockTime(BigInt(cursor[0].value))) * 1000);
    await db.tx(async (tx) => {
      const expired = await tx.query<{ address: string; amount_micro: string }>(
        `update usdc_withdrawals set status = 'expired' where status = 'issued' and deadline < $1 and deadline < $2 returning address, amount_micro`,
        [cutoff, mirroredTo],
      );
      for (const w of expired) await releaseUsdc(tx, w.address, BigInt(w.amount_micro));
    });
  }

  /**
   * Records trades on-chain. Simulates first, so an invalid batch costs no gas and surfaces
   * the contract's reason. Returns each trade's outcome keyed by trade id.
   */
  async settle(trades: TradeArgs[]): Promise<Map<Hex, SettledTrade>> {
    let request;
    try {
      ({ request } = await this.publicClient.simulateContract({
        address: this.address,
        abi: vaultAbi,
        functionName: 'settle',
        args: [trades],
        account: this.operator,
      }));
    } catch (err) {
      throw toSettleReverted(err);
    }
    const hash = await this.walletClient.writeContract(request);
    // Stardust is released on the strength of this receipt, so wait out shallow reorgs first.
    const receipt = await this.publicClient.waitForTransactionReceipt({ hash, confirmations: Math.max(1, Number(this.confirmations)) });
    if (receipt.status !== 'success') {
      // It passed the simulation and then failed in its block: something changed in between, such
      // as the buyer cancelling the bid. Ask the contract again, now that the block is in, so the
      // caller gets the contract's own reason instead of a bare "reverted".
      // If that read fails for a reason of its own, its error is thrown as it is and the next pass
      // starts again from the contract's state.
      try {
        await this.publicClient.simulateContract({ address: this.address, abi: vaultAbi, functionName: 'settle', args: [trades], account: this.operator });
      } catch (err) {
        throw toSettleReverted(err);
      }
      throw new SettleReverted('transaction reverted on-chain');
    }

    const out = new Map<Hex, SettledTrade>();
    for (const log of parseEventLogs({ abi: vaultAbi, logs: receipt.logs, eventName: 'Settled' })) {
      out.set(log.args.id, { txHash: hash, cost: log.args.cost, fee: log.args.fee, paidDirect: log.args.paidDirect });
    }
    return out;
  }

  /**
   * Looks up the Settled event of a trade the contract says is already used. Searches back
   * from the confirmed head a chunk at a time, since a node refuses a wide range in one query,
   * and stops once it is past `notBefore` (unix seconds): pass a time safely before the trade
   * was matched, as it cannot have settled earlier.
   */
  async findSettled(id: Hex, notBefore: bigint): Promise<SettledTrade | null> {
    const tip = await this.publicClient.getBlockNumber({ cacheTime: 0 });
    let toBlock = tip > this.confirmations ? tip - this.confirmations : 0n;
    for (;;) {
      const fromBlock = toBlock >= this.logChunk ? toBlock - this.logChunk + 1n : 0n;
      const logs = await this.publicClient.getContractEvents({
        address: this.address,
        abi: vaultAbi,
        eventName: 'Settled',
        args: { id },
        fromBlock,
        toBlock,
      });
      const log = logs[0];
      if (log) {
        const { cost, fee, paidDirect } = log.args;
        if (cost === undefined || fee === undefined || paidDirect === undefined) return null;
        return { txHash: log.transactionHash, cost, fee, paidDirect };
      }
      if (fromBlock === 0n || (await this.blockTime(fromBlock)) < notBefore) return null;
      toBlock = fromBlock - 1n;
    }
  }
}

/** kv key: users whose withdrawals are mirrored but whose holds are not yet settled. */
const UNSETTLED_KEY = 'vault_unsettled_withdrawals';

function toSettleReverted(err: unknown): Error {
  if (err instanceof BaseError) {
    const revert = err.walk((e) => e instanceof ContractFunctionRevertedError);
    if (revert instanceof ContractFunctionRevertedError) {
      return new SettleReverted(revert.data?.errorName ?? revert.reason ?? revert.shortMessage);
    }
  }
  return err instanceof Error ? err : new Error(String(err));
}
