import { createConfig, http, injected } from 'wagmi';
import { arbitrum, base, baseSepolia, bsc, foundry, mainnet } from 'wagmi/chains';
import { bridgingOn, readChainId } from './chain';
import { readVaultSetting, type VaultConfig } from './vault';

/** Stops the site with a clear error when the setting names a network it does not know. */
export const CHAIN_ID = readChainId(process.env.NEXT_PUBLIC_CHAIN_ID);
/** The market's network: Base, Base Sepolia for a test deployment, or a local node. */
export const chain = { [base.id]: base, [baseSepolia.id]: baseSepolia, [foundry.id]: foundry }[CHAIN_ID];
/** The same id, typed as one of the configured chains for wagmi's actions. */
export const chainId = chain.id;

/**
 * The escrow contract, fixed when the site is built. What the market server reports is checked
 * against this and never used in its place (see lib/vault.ts). The network compared is the one
 * the wallet is really asked to use, so a chain id this file does not know fails closed.
 */
export const VAULT: VaultConfig = {
  setting: readVaultSetting(process.env.NEXT_PUBLIC_VAULT_ADDRESS),
  chainId: chain.id,
  production: process.env.NODE_ENV === 'production',
};

// Onchain Heroes only accepts plain wallets, so a browser-wallet connector is all we need.
/** Bridging starts on another network, so the wallet must be able to switch to these too. */
export const BRIDGE_ENABLED = bridgingOn(process.env.NEXT_PUBLIC_BRIDGE_ENABLED, CHAIN_ID);

export const wagmiConfig = createConfig({
  chains: BRIDGE_ENABLED ? [chain, mainnet, arbitrum, bsc] : [chain],
  connectors: [injected()],
  transports: {
    // NEXT_PUBLIC_RPC_URL is for the market's own network, whichever of the two it is.
    [base.id]: http(CHAIN_ID === base.id ? process.env.NEXT_PUBLIC_RPC_URL : undefined),
    [baseSepolia.id]: http(CHAIN_ID === baseSepolia.id ? process.env.NEXT_PUBLIC_RPC_URL : undefined),
    [foundry.id]: http('http://127.0.0.1:8545'),
    [mainnet.id]: http(process.env.NEXT_PUBLIC_RPC_URL_ETHEREUM),
    [arbitrum.id]: http(process.env.NEXT_PUBLIC_RPC_URL_ARBITRUM),
    [bsc.id]: http(process.env.NEXT_PUBLIC_RPC_URL_BSC),
  } as any,
  ssr: true,
});
