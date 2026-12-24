/**
 * Sign-in with a wallet signature (EIP-4361), and the signed cookies that carry the nonce and
 * the session. Cookies are HMAC-signed with SESSION_SECRET; there is no server-side session
 * store.
 */
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { verifyMessage } from 'viem';
import { parseSiweMessage, validateSiweMessage } from 'viem/siwe';

export const SESSION_COOKIE = 'sm_session';
export const NONCE_COOKIE = 'sm_nonce';
export const SESSION_TTL_S = 7 * 24 * 3600;
const NONCE_TTL_S = 600;
const MAX_ISSUED_AT_SKEW_MS = 10 * 60 * 1000;

function mac(secret: string, payload: string): string {
  return createHmac('sha256', secret).update(payload).digest('base64url');
}

function seal(secret: string, payload: string): string {
  return `${payload}.${mac(secret, payload)}`;
}

function unseal(secret: string, token: string | undefined): string | null {
  if (!token) return null;
  const cut = token.lastIndexOf('.');
  if (cut <= 0) return null;
  const payload = token.slice(0, cut);
  const given = Buffer.from(token.slice(cut + 1));
  const expected = Buffer.from(mac(secret, payload));
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;
  return payload;
}

export function newNonce(secret: string, now: Date): { nonce: string; cookie: string } {
  const nonce = randomBytes(16).toString('hex');
  const expires = Math.floor(now.getTime() / 1000) + NONCE_TTL_S;
  return { nonce, cookie: seal(secret, `n:${nonce}:${expires}`) };
}

function readNonce(secret: string, cookie: string | undefined, now: Date): string | null {
  const payload = unseal(secret, cookie);
  if (!payload) return null;
  const [kind, nonce, expires] = payload.split(':');
  if (kind !== 'n' || !nonce || Number(expires) * 1000 < now.getTime()) return null;
  return nonce;
}

export function newSession(secret: string, address: string, now: Date): string {
  const expires = Math.floor(now.getTime() / 1000) + SESSION_TTL_S;
  return seal(secret, `s:${address.toLowerCase()}:${expires}`);
}

/** Returns the signed-in address (lowercase), or null. */
export function readSession(secret: string, cookie: string | undefined, now: Date): string | null {
  const payload = unseal(secret, cookie);
  if (!payload) return null;
  const [kind, address, expires] = payload.split(':');
  if (kind !== 's' || !address || Number(expires) * 1000 < now.getTime()) return null;
  return address;
}

export interface SiweCheck {
  secret: string;
  siteDomain: string;
  chainId: number;
  nonceCookie: string | undefined;
  now: Date;
}

/**
 * Verifies a sign-in message: it must be for this site and chain, carry the nonce we issued to
 * this browser, be recent, and be signed by the address it names. Returns that address.
 */
export async function verifySignIn(message: string, signature: `0x${string}`, check: SiweCheck): Promise<string | null> {
  const nonce = readNonce(check.secret, check.nonceCookie, check.now);
  if (!nonce) return null;

  const parsed = parseSiweMessage(message);
  if (!parsed.address || parsed.chainId !== check.chainId) return null;
  if (!validateSiweMessage({ message: parsed, domain: check.siteDomain, nonce, time: check.now })) return null;
  if (!parsed.issuedAt || Math.abs(parsed.issuedAt.getTime() - check.now.getTime()) > MAX_ISSUED_AT_SKEW_MS) return null;

  let valid = false;
  try {
    valid = await verifyMessage({ address: parsed.address, message, signature });
  } catch {
    valid = false;
  }
  return valid ? parsed.address.toLowerCase() : null;
}
