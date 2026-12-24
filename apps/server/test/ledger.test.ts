import { beforeEach, describe, expect, it } from 'vitest';
import type { Db } from '../src/db/client';
import {
  completeSend,
  credit,
  finalizeFill,
  holdForSend,
  InsufficientBalance,
  ledgerTotal,
  matchFill,
  refundSend,
  release,
  reserve,
  reverseFill,
  takeFee,
} from '../src/ledger';
import { clearHalt, halt, haltState } from '../src/halts';
import { account, memoryDb, systemBalance } from './helpers/db';

const SELLER = '0xseller';
const BUYER = '0xbuyer';
let db: Db;

beforeEach(async () => {
  db = await memoryDb();
});

describe('stardust ledger', () => {
  it('reserves part of a credited balance', async () => {
    await db.tx((tx) => credit(tx, SELLER, 1_000n));
    await db.tx((tx) => reserve(tx, SELLER, 600n));
    expect(await account(db, SELLER)).toMatchObject({ free: 400n, reserved: 600n });
  });

  it('refuses to reserve more than is free and changes nothing', async () => {
    await db.tx((tx) => credit(tx, SELLER, 1_000n));
    await expect(db.tx((tx) => reserve(tx, SELLER, 1_001n))).rejects.toBeInstanceOf(InsufficientBalance);
    expect(await account(db, SELLER)).toMatchObject({ free: 1_000n, reserved: 0n });
  });

  it('refuses any move from an account that does not exist', async () => {
    await expect(db.tx((tx) => reserve(tx, '0xnobody', 1n))).rejects.toBeInstanceOf(InsufficientBalance);
  });

  it('releases a reservation back to free', async () => {
    await db.tx((tx) => credit(tx, SELLER, 1_000n));
    await db.tx((tx) => reserve(tx, SELLER, 600n));
    await db.tx((tx) => release(tx, SELLER, 600n));
    expect(await account(db, SELLER)).toMatchObject({ free: 1_000n, reserved: 0n });
  });

  it('moves a fill to the buyer as pending, then finalises it net of the fee', async () => {
    await db.tx((tx) => credit(tx, SELLER, 2_000_000n));
    await db.tx((tx) => reserve(tx, SELLER, 2_000_000n));
    await db.tx((tx) => matchFill(tx, SELLER, BUYER, 1_000_000n));
    expect(await account(db, SELLER)).toMatchObject({ reserved: 1_000_000n });
    expect(await account(db, BUYER)).toMatchObject({ free: 0n, pending: 1_000_000n });

    await db.tx((tx) => finalizeFill(tx, BUYER, 1_000_000n, 5_000n));
    expect(await account(db, BUYER)).toMatchObject({ free: 995_000n, pending: 0n });
    expect(await systemBalance(db, 'fee')).toBe(5_000n);
  });

  it('reverses a fill back to the seller’s free balance with no fee', async () => {
    await db.tx((tx) => credit(tx, SELLER, 1_000_000n));
    await db.tx((tx) => reserve(tx, SELLER, 1_000_000n));
    await db.tx((tx) => matchFill(tx, SELLER, BUYER, 1_000_000n));
    await db.tx((tx) => reverseFill(tx, SELLER, BUYER, 1_000_000n));
    expect(await account(db, SELLER)).toMatchObject({ free: 1_000_000n, reserved: 0n });
    expect(await account(db, BUYER)).toMatchObject({ free: 0n, pending: 0n });
    expect(await systemBalance(db, 'fee')).toBe(0n);
  });

  it('holds a balance for a send, and can refund or complete it', async () => {
    await db.tx((tx) => credit(tx, SELLER, 1_000n));
    await db.tx((tx) => holdForSend(tx, SELLER, 1_000n));
    expect(await account(db, SELLER)).toMatchObject({ free: 0n, sending: 1_000n });
    await db.tx((tx) => refundSend(tx, SELLER, 1_000n));
    expect(await account(db, SELLER)).toMatchObject({ free: 1_000n, sending: 0n });
    await db.tx((tx) => holdForSend(tx, SELLER, 400n));
    await db.tx((tx) => completeSend(tx, SELLER, 400n));
    expect(await account(db, SELLER)).toMatchObject({ free: 600n, sending: 0n });
  });

  it('rolls back every step of a transaction that fails part-way', async () => {
    await db.tx((tx) => credit(tx, SELLER, 1_000n));
    await expect(
      db.tx(async (tx) => {
        await reserve(tx, SELLER, 500n);
        await reserve(tx, SELLER, 600n);
      }),
    ).rejects.toBeInstanceOf(InsufficientBalance);
    expect(await account(db, SELLER)).toMatchObject({ free: 1_000n, reserved: 0n });
  });

  it('keeps the total constant except when Stardust actually leaves the hub', async () => {
    const total = () => db.tx((tx) => ledgerTotal(tx));
    await db.tx((tx) => credit(tx, SELLER, 2_000_000n));
    expect(await total()).toBe(2_000_000n);

    await db.tx((tx) => reserve(tx, SELLER, 1_500_000n));
    await db.tx((tx) => release(tx, SELLER, 500_000n));
    await db.tx((tx) => matchFill(tx, SELLER, BUYER, 600_000n));
    await db.tx((tx) => finalizeFill(tx, BUYER, 600_000n, 3_000n));
    await db.tx((tx) => matchFill(tx, SELLER, BUYER, 400_000n));
    await db.tx((tx) => reverseFill(tx, SELLER, BUYER, 400_000n));
    await db.tx((tx) => holdForSend(tx, BUYER, 100_000n));
    await db.tx((tx) => refundSend(tx, BUYER, 100_000n));
    expect(await total()).toBe(2_000_000n);

    await db.tx((tx) => holdForSend(tx, BUYER, 100_000n));
    expect(await total()).toBe(2_000_000n);
    await db.tx((tx) => completeSend(tx, BUYER, 100_000n));
    expect(await total()).toBe(1_900_000n);

    await db.tx((tx) => takeFee(tx, 3_000n));
    expect(await total()).toBe(1_897_000n);
    await expect(db.tx((tx) => takeFee(tx, 1n))).rejects.toBeInstanceOf(InsufficientBalance);
  });
});

describe('halts', () => {
  it('starts clear, records a reason, and clears again', async () => {
    expect(await haltState(db)).toEqual({ halted: false });
    await halt(db, 'hub mismatch');
    const state = await haltState(db);
    expect(state.halted).toBe(true);
    expect(state.reason).toBe('hub mismatch');
    expect(state.since).toBeInstanceOf(Date);
    await clearHalt(db);
    expect(await haltState(db)).toEqual({ halted: false });
  });

  it('keeps the first reason when halted twice', async () => {
    await halt(db, 'first');
    await halt(db, 'second');
    expect((await haltState(db)).reason).toBe('first');
  });
});
