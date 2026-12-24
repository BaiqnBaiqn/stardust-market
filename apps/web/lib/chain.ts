/**
 * Which network the market runs on, read from NEXT_PUBLIC_CHAIN_ID. Pure, so it can be tested
 * and used on the server as well as in the browser.
 */
export const BASE_ID = 8453;
/** Base, Base Sepolia (test deployments) and a local anvil node. */
export const MARKET_CHAIN_IDS = [BASE_ID, 84532, 31337] as const;
export type MarketChainId = (typeof MARKET_CHAIN_IDS)[number];

/**
 * The market's chain id. Base when the setting is absent. Anything else that is not a network
 * this site knows stops the site with an error, because carrying on as Base would put a wallet
 * on the wrong network without saying so.
 */
export function readChainId(text: string | undefined): MarketChainId {
  const value = text?.trim();
  if (!value) return BASE_ID;
  const id = MARKET_CHAIN_IDS.find((known) => String(known) === value);
  if (id === undefined) {
    throw new Error(`NEXT_PUBLIC_CHAIN_ID is "${value}", which is not a network this site knows. Use one of: ${MARKET_CHAIN_IDS.join(', ')}.`);
  }
  return id;
}

/** Bridging brings USDC to Base, so it is on only when switched on and the market is on Base. */
export function bridgingOn(setting: string | undefined, chainId: number): boolean {
  return setting === 'true' && chainId === BASE_ID;
}
