import { formatStardust, formatUsdc } from '@sm/core';

const group = (s: string) => {
  const [whole = '0', frac] = s.split('.');
  return `${whole.replace(/\B(?=(\d{3})+(?!\d))/g, ',')}${frac ? `.${frac}` : ''}`;
};

/** msd string or bigint -> "1,250.037". */
export const sd = (msd: string | bigint) => group(formatStardust(BigInt(msd)));
/** micro string or bigint -> "31.05". */
export const usd = (micro: string | bigint) => group(formatUsdc(BigInt(micro)));
/** Price in micro-USDC per Stardust -> "0.0315". */
export const price = (micro: string | bigint) => (Number(BigInt(micro)) / 1e6).toFixed(4);

export const shortAddress = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;

export function errorText(err: unknown): string {
  if (err && typeof err === 'object') {
    const e = err as { shortMessage?: string; message?: string };
    if (e.shortMessage) return e.shortMessage;
    if (e.message) return e.message.split('\n')[0]!;
  }
  return 'Something went wrong';
}
