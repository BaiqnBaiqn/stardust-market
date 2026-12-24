const GITHUB = 'https://github.com/BaiqnBaiqn/stardust-market';
const BASE_ID = '8453';

/**
 * Where to check this market for yourself: the contract, the code it was built from, and the
 * independent record that the two match. Shown at the bottom of every page. The links are shown
 * only for the real contract on Base; a test build has nothing to point at.
 */
export function Verify() {
  const vault = process.env.NEXT_PUBLIC_VAULT_ADDRESS ?? '';
  const onBase = (process.env.NEXT_PUBLIC_CHAIN_ID || BASE_ID) === BASE_ID && /^0x[0-9a-fA-F]{40}$/.test(vault);
  return (
    <section className="panel verify" aria-label="Check this market yourself">
      <div className="verify-text">
        <p>
          <strong>Check it yourself.</strong> The code is public. The contract that holds USDC is verified against it and cannot be upgraded.
        </p>
        {onBase && <p className="verify-address">{vault}</p>}
      </div>
      <div className="verify-links">
        {onBase && (
          <a className="button" href={`https://basescan.org/address/${vault}`} target="_blank" rel="noreferrer">
            Contract on Basescan
          </a>
        )}
        <a className="button" href={GITHUB} target="_blank" rel="noreferrer">
          Code on GitHub
        </a>
        {onBase && (
          <a className="button" href={`https://repo.sourcify.dev/contracts/full_match/8453/${vault}/`} target="_blank" rel="noreferrer">
            Match on Sourcify
          </a>
        )}
      </div>
    </section>
  );
}
