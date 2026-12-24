import { parseEther } from 'viem';
import { z } from 'zod';

const hex = (bytes: number) => z.string().regex(new RegExp(`^0x[0-9a-fA-F]{${bytes * 2}}$`));

const schema = z.object({
  DATABASE_URL: z.string().min(1),
  SESSION_SECRET: z.string().min(32),
  HUB_PRIVATE_KEY: hex(32),
  OPERATOR_PRIVATE_KEY: hex(32),
  BASE_RPC_URL: z.string().url(),
  VAULT_ADDRESS: hex(20),
  CHAIN_ID: z.coerce.number().int().default(8453),
  /** Block the vault was deployed in. Events are mirrored from here on first start. */
  VAULT_START_BLOCK: z.coerce.bigint().optional(),
  OWNER_GAME_ADDRESS: hex(20),
  GAME_BASE_URL: z.string().url().default('https://play.onchainheroes.xyz/api'),
  HUB_USERNAME: z.string().default(''),
  WINDDOWN_LEAD_HOURS: z.coerce.number().positive().default(6),
  HOURLY_SETTLE_CAP: z.coerce.bigint().default(10_000_000_000n),
  WEB_ORIGIN: z.string().default('http://localhost:3000'),
  SITE_DOMAIN: z.string().default('localhost:3000'),
  PORT: z.coerce.number().int().default(8080),
  TRUSTED_PROXY_HOPS: z.coerce.number().int().min(0).default(1),
  /** Most blocks asked for in one log query. Must not exceed the RPC provider's eth_getLogs range limit. */
  LOG_CHUNK_BLOCKS: z.coerce.number().int().min(1).default(1_000),
  /**
   * Blocks to wait before trusting a chain event. Base makes a block every 0.2 seconds (measured
   * 2026-12-22), so 30 is about six seconds, the wait the owner chose.
   */
  CONFIRMATION_BLOCKS: z.coerce.number().int().min(0).default(30),
  /** Where operator alerts are posted (a Slack-style or Discord-style webhook). No alerts when empty. */
  ALERT_WEBHOOK_URL: z
    .string()
    .optional()
    .transform((v) => v || undefined)
    .pipe(z.string().url().optional()),
  /** Alert when the operator wallet, which pays the gas for settlements, holds less ETH than this. Read as wei. */
  OPERATOR_MIN_ETH: z
    .string()
    .regex(/^\d+(\.\d{1,18})?$/, 'must be an amount of ETH such as 0.002')
    .default('0.002')
    .transform((v) => parseEther(v)),
  RESTING_BIDS_ENABLED: z
    .enum(['true', 'false'])
    .default('true')
    .transform((v) => v === 'true'),
});

export type Config = z.infer<typeof schema>;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  return schema.parse(env);
}

/** Timer intervals in milliseconds. */
export const INTERVALS = {
  deposits: 10_000,
  sends: 2_000,
  chain: 3_000,
  settlement: 3_000,
  reconcile: 60_000,
  usdcReconcile: 60_000,
  gameState: 60_000,
  bidExpiry: 30_000,
  feeSweep: 3_600_000,
  windDown: 30_000,
  eligibilityTtl: 600_000,
  unbackedBids: 30_000,
  mirrorWatch: 30_000,
  operatorEth: 300_000,
} as const;
