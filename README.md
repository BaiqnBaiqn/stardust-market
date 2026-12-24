<img src="assets/icon.svg" width="64" height="64" alt="">

# Stardust Market

A market where Onchain Heroes players trade Stardust for USDC on Base: https://stardustmarket.xyz

Independent. Not affiliated with or endorsed by Onchain Heroes.

This is the code that runs the site, published so anyone can read it and check it against what is deployed.

## How it works

Stardust is a balance inside the game, not a token, so it cannot be held by a contract. The market is custodial for Stardust and not for USDC:

- Sellers send Stardust to a game account the market runs (the hub). The server credits it, matches orders, and sends Stardust on to buyers in the game.
- Buyers put USDC in an escrow contract on Base. The contract pays a seller only against a bid the buyer signed, for no more than the buyer agreed.
- The game stops all Stardust sends at a deadline. The market stops trading 30 minutes before it and sends back what is left, as far as that time allows.

## What you are trusting

- Stardust you deposit is held in a game account we control. The game's team can freeze or change it.
- The USDC contract has not been audited.
- The server confirms that Stardust was delivered. You are trusting it to do that honestly.
- Stardust expires. Trading stops shortly before the game stops sends. Selling or withdrawing your Stardust before then is your responsibility; Stardust still here when sends stop is lost.

USDC is the part you do not have to trust us with. The contract lets you take your USDC out alone: request it, wait 30 minutes, complete it. See `requestWithdraw` and `executeWithdraw` in the contract, or https://stardustmarket.xyz/withdraw.

## Check the contract

| | |
|---|---|
| Contract | [`0xee8FeCcEc3fd720397bbdBF5241Cb38Ab2811696`](https://basescan.org/address/0xee8FeCcEc3fd720397bbdBF5241Cb38Ab2811696) on Base |
| Source | [`contracts/src/StardustVault.sol`](contracts/src/StardustVault.sol) |
| Verified | [exact match on Sourcify](https://repo.sourcify.dev/contracts/full_match/8453/0xee8FeCcEc3fd720397bbdBF5241Cb38Ab2811696/) |
| Token | USDC on Base, `0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913` |
| Upgradeable | No |

To check it yourself, build the contract and compare it with what is on chain:

```sh
pnpm install
forge build --root contracts
cast code 0xee8FeCcEc3fd720397bbdBF5241Cb38Ab2811696 --rpc-url https://mainnet.base.org
```

The compiler settings are in [`contracts/foundry.toml`](contracts/foundry.toml). The owner, operator and fee recipient can be read from the contract: `owner()`, `operator()`, `feeRecipient()`.

What each key can do:

- **Operator:** settle a trade, and only with a bid the buyer signed, for no more than the buyer agreed.
- **Owner:** pause deposits and settlement, replace the operator and the fee recipient, set the fee (1% at most) and set the deposit and settlement limits. No owner function moves a user's balance.
- **You:** withdrawals are never paused. Only your wallet can withdraw your USDC.

## Fees

0.5% of the Stardust from the buyer and 0.5% of the USDC from the seller. Swaps and bridges into USDC: 0.1%.

## What is in here

| Path | What it is |
|---|---|
| `contracts/` | The USDC escrow and its tests (Foundry). |
| `packages/core` | Amounts, signing types and the contract ABI, shared by server and site. |
| `apps/server` | The server: order book, balances, deposit matching, the send queue, settlement, wind-down. |
| `apps/web` | The site (Next.js). `lib/swap.ts` and `lib/relay.ts` check every third-party swap and bridge quote before a wallet is asked to sign. |

## Run the tests

```sh
pnpm install
pnpm test
```

Needs Node 22, pnpm 9 and [Foundry](https://getfoundry.sh).

## Licence

MIT. See [LICENSE](LICENSE).
