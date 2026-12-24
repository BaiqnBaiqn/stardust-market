import type { Metadata } from 'next';
import Link from 'next/link';
import { EndTimeline } from '@/components/EndTimeline';
import { NoUsdc } from '@/components/NoUsdc';
import { RiskNotice } from '@/components/RiskNotice';
import { SWAP_FEE } from '@/lib/swap';

export const metadata: Metadata = {
  title: 'How it works',
  description: 'How buying, selling, deposits, withdrawals and fees work on Stardust Market, and what you are trusting when you use it.',
};

export default function HowItWorks() {
  return (
    <div className="page guide">
      <header className="masthead">
        <div>
          <p className="wordmark">
            <Link href="/">Stardust Market</Link>
          </p>
          <p className="disclaimer">Independent. Not affiliated with or endorsed by Onchain Heroes.</p>
        </div>
        <Link href="/" className="button">
          Back to the market
        </Link>
      </header>

      <main>
        <section className="panel">
          <h1>Trade Stardust for USDC with other players</h1>
          <div className="flow" role="img" aria-label="Stardust goes from the seller, through the market, to the buyer. USDC goes from the buyer, through the market, to the seller.">
            <div className="node">
              <span>Seller</span>
            </div>
            <div className="lanes">
              <span className="lane forward">Stardust</span>
              <span className="lane back">USDC</span>
            </div>
            <div className="node hub">
              <span>Market</span>
            </div>
            <div className="lanes">
              <span className="lane forward">Stardust</span>
              <span className="lane back">USDC</span>
            </div>
            <div className="node">
              <span>Buyer</span>
            </div>
          </div>
          <p className="muted">Sign in with the wallet you use in the game.</p>
        </section>

        <div className="pair">
          <section className="panel">
            <h2>Sell</h2>
            <ol className="steps">
              <li>
                <span>Deposit Stardust</span>
                <small>Send the exact amount we show, in the game.</small>
              </li>
              <li>
                <span>Sell now or set a price</span>
                <small>Your price waits for a buyer.</small>
              </li>
              <li>
                <span>Get USDC</span>
                <small>Paid to your wallet on Base.</small>
              </li>
            </ol>
          </section>

          <section className="panel">
            <h2>Buy</h2>
            <ol className="steps">
              <li>
                <span>Put in USDC</span>
                <small>Held in a contract on Base. <NoUsdc /></small>
              </li>
              <li>
                <span>Buy now or set a price</span>
                <small>Your price waits for a seller.</small>
              </li>
              <li>
                <span>Get Stardust</span>
                <small>Sent to your game account, or kept here to resell.</small>
              </li>
            </ol>
          </section>
        </div>

        <section className="panel">
          <h2>Take it out any time</h2>
          <dl className="exits">
            <div>
              <dt>Stardust</dt>
              <dd>To your game account</dd>
            </div>
            <div>
              <dt>USDC</dt>
              <dd>To your wallet</dd>
            </div>
            <div>
              <dt>If we are offline</dt>
              <dd>USDC in 30 minutes, without us</dd>
            </div>
          </dl>
        </section>

        <section className="panel">
          <h2>It ends with the game event</h2>
          <EndTimeline />
          <p className="muted">The game sets these times and can move them. The clock on the market always shows the latest.</p>
        </section>

        <RiskNotice />
      </main>

      <footer className="foot">
        <p>
          Fees: 0.5% of the Stardust from the buyer and 0.5% of the USDC from the seller.
          {SWAP_FEE && ` Swaps to USDC: ${SWAP_FEE.bps / 100}%.`}
        </p>
        <p>
          Check it yourself: <a href="https://github.com/BaiqnBaiqn/stardust-market">the code</a> and{' '}
          <a href="https://basescan.org/address/0xee8FeCcEc3fd720397bbdBF5241Cb38Ab2811696">the contract</a>.
        </p>
      </footer>
    </div>
  );
}
