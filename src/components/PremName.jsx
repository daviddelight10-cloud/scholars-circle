// Shared premium name writing — shimmering gold gradient + trailing diamond.
// Used on leaderboard rows, podium, home circle card, board sheet, profile sheets.

// Crisp diamond badge — replaces the ⭐ emoji for premium members.
export function PremDiamond({ size = 11 }) {
  return (
    <svg className="prem-diamond" width={size} height={size} viewBox="0 0 24 24" fill="none" aria-label="Premium">
      <path d="M6 3h12l4 6-10 12L2 9l4-6z" fill="currentColor" opacity="0.9" />
      <path d="M2 9h20M12 21L8 9l4-6 4 6-4 12" stroke="#7a5200" strokeWidth="1" fill="none" opacity="0.55" />
    </svg>
  );
}

// Premium name — gradient shimmer + trailing diamond. The diamond sits
// outside the gradient span: background-clip:text makes children transparent.
export default function PremName({ name }) {
  return (
    <>
      <span className="prem-name">{name}</span>
      <PremDiamond />
    </>
  );
}
