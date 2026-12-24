import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export function fixture(name: string): unknown {
  const path = fileURLToPath(new URL(`../../src/game/fixtures/${name}.json`, import.meta.url));
  return JSON.parse(readFileSync(path, 'utf8'));
}

export interface Call {
  method: string;
  path: string;
  headers: Record<string, string>;
  body: any;
}

type Reply = { status?: number; json?: unknown; text?: string; setCookie?: string } | Error;
type Handler = (call: Call) => Reply | undefined;

/**
 * A scripted stand-in for the game's HTTP API. Handlers are tried in order; the first that
 * returns a reply wins. Every request is recorded in `calls`.
 */
export function fakeFetch(...handlers: Handler[]) {
  const calls: Call[] = [];
  const fetchImpl = (async (input: any, init: any = {}) => {
    const url = new URL(String(input));
    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries((init.headers ?? {}) as Record<string, string>)) headers[k.toLowerCase()] = v;
    const call: Call = {
      method: (init.method ?? 'GET').toUpperCase(),
      path: url.pathname.replace(/^\/api/, '') + url.search,
      headers,
      body: init.body ? JSON.parse(init.body) : undefined,
    };
    calls.push(call);
    for (const handler of handlers) {
      const reply = handler(call);
      if (!reply) continue;
      if (reply instanceof Error) throw reply;
      const resHeaders = new Headers({ 'content-type': reply.text !== undefined ? 'text/plain' : 'application/json' });
      if (reply.setCookie) resHeaders.append('set-cookie', reply.setCookie);
      return new Response(reply.text ?? JSON.stringify(reply.json ?? {}), { status: reply.status ?? 200, headers: resHeaders });
    }
    return new Response(JSON.stringify({ error: { code: 'NOT_FOUND', message: `no handler for ${call.method} ${call.path}` } }), {
      status: 404,
      headers: { 'content-type': 'application/json' },
    });
  }) as typeof fetch;
  return { fetch: fetchImpl, calls };
}

/** Handlers for a successful sign-in. */
export const loginHandlers: Handler[] = [
  (c) => (c.path === '/auth/session/nonce' ? { text: 'tEpEU8CF5sIc6jkSl', setCookie: 'siwe=nonce-cookie; Path=/; HttpOnly' } : undefined),
  (c) =>
    c.path === '/auth/session/verify'
      ? { json: { ok: true, address: '0x0' }, setCookie: 'siwe=session-cookie; Path=/; HttpOnly' }
      : undefined,
];

export function on(method: string, path: string | RegExp, reply: Reply | ((c: Call) => Reply)): Handler {
  return (c) => {
    if (c.method !== method) return undefined;
    if (typeof path === 'string' ? c.path !== path : !path.test(c.path)) return undefined;
    return typeof reply === 'function' ? reply(c) : reply;
  };
}
