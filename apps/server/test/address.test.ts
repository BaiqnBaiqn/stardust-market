import { describe, expect, it } from 'vitest';
import { requireAddress } from '../src/address';
import { loadConfig } from '../src/config';

describe('requireAddress', () => {
  const GOOD = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';
  it('returns a valid address in lower case', () => {
    expect(requireAddress(GOOD, 'address')).toBe(GOOD.toLowerCase());
    expect(requireAddress(GOOD.toLowerCase(), 'address')).toBe(GOOD.toLowerCase());
  });

  it('refuses anything that is not an address: missing, short, long, not hex, or a typo in a checksummed one', () => {
    const bad = [undefined, '', '0xabc', `${GOOD}00`, GOOD.slice(2), `0x${'zz'.repeat(20)}`, 'entry-123', GOOD.replace('fCD6', 'fcd6')];
    for (const value of bad) expect(() => requireAddress(value, 'address'), String(value)).toThrow(/address/);
  });
});

describe('loadConfig', () => {
  const base = {
    DATABASE_URL: 'postgres://x', SESSION_SECRET: 's'.repeat(32), HUB_PRIVATE_KEY: `0x${'11'.repeat(32)}`, OPERATOR_PRIVATE_KEY: `0x${'22'.repeat(32)}`,
    BASE_RPC_URL: 'https://rpc.example.com', VAULT_ADDRESS: `0x${'33'.repeat(20)}`, OWNER_GAME_ADDRESS: `0x${'44'.repeat(20)}`,
  };

  it('defaults: 1,000 blocks per log query, no alerts, warn below 0.002 ETH', () => {
    const cfg = loadConfig(base);
    expect(cfg.LOG_CHUNK_BLOCKS).toBe(1000);
    expect(cfg.ALERT_WEBHOOK_URL).toBeUndefined();
    expect(cfg.OPERATOR_MIN_ETH).toBe(2_000_000_000_000_000n);
  });

  it('reads the settings, and treats an empty webhook address as none', () => {
    const cfg = loadConfig({ ...base, LOG_CHUNK_BLOCKS: '500', ALERT_WEBHOOK_URL: 'https://hooks.example.com/x', OPERATOR_MIN_ETH: '0.01' });
    expect(cfg.LOG_CHUNK_BLOCKS).toBe(500);
    expect(cfg.ALERT_WEBHOOK_URL).toBe('https://hooks.example.com/x');
    expect(cfg.OPERATOR_MIN_ETH).toBe(10_000_000_000_000_000n);
    expect(loadConfig({ ...base, ALERT_WEBHOOK_URL: '' }).ALERT_WEBHOOK_URL).toBeUndefined();
  });

  it('refuses a chunk size below 1, a webhook that is not an address, or an amount that is not a number', () => {
    expect(() => loadConfig({ ...base, LOG_CHUNK_BLOCKS: '0' })).toThrow();
    expect(() => loadConfig({ ...base, ALERT_WEBHOOK_URL: 'not a url' })).toThrow();
    expect(() => loadConfig({ ...base, OPERATOR_MIN_ETH: 'lots' })).toThrow();
  });
});
