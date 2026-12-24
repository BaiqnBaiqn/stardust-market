export function RiskNotice() {
  return (
    <aside className="risk" aria-label="Risks of using this market">
      <ul>
        <li>Stardust you deposit is held in a game account we control. The game’s team can freeze or change it. That risk is yours.</li>
        <li>The USDC contract has not been audited.</li>
        <li>We confirm that Stardust was delivered. You are trusting us to do that honestly.</li>
        <li>Stardust expires. Trading stops before the game’s send deadline.</li>
      </ul>
    </aside>
  );
}
