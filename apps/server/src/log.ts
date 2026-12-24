/**
 * An error as it may be written to a log. Network errors quote the address they were sent to,
 * and an RPC provider's address carries its key, so every URL is cut down to its host.
 */
export function safeError(err: unknown): string {
  const text = err instanceof Error ? err.message : String(err);
  return text.replace(/\b(https?|wss?):\/\/([^\s/"'?#@]*@)?([^\s/"'?#:]+)[^\s"']*/gi, '$1://$3/[hidden]');
}
