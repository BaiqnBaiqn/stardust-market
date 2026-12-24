import { describe, expect, it } from 'vitest';
import { safeError } from '../src/log';

describe('safeError', () => {
  it('keeps the host of a URL and drops the path, query and credentials, where a key would sit', () => {
    const msg = safeError(new Error('HTTP request failed. URL: https://base-mainnet.example.com/v2/SECRETKEY123?x=1 Details: timeout'));
    expect(msg).toContain('base-mainnet.example.com');
    expect(msg).toContain('timeout');
    expect(msg).not.toContain('SECRETKEY123');
    expect(safeError('wss://user:pass@rpc.example.org:8546/ws/abc')).toBe('wss://rpc.example.org/[hidden]');
  });
  it('leaves ordinary messages alone and copes with non-errors', () => {
    expect(safeError(new Error('Not enough Stardust'))).toBe('Not enough Stardust');
    expect(safeError(42)).toBe('42');
  });
});
