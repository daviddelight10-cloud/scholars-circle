import { Brain, Flame, Swords, ArrowRight } from "lucide-react";
import AiOrb from "../../components/AiOrb.jsx";
import "./dailyChallenge.css";

const PERKS = [
  { Icon: Brain, title: "Quizzes from your own notes", sub: "Drop in a PDF — get exam-style questions in seconds" },
  { Icon: Flame, title: "Streaks that make revision stick", sub: "Spaced repetition remembers what you're about to forget" },
  { Icon: Swords, title: "Compete with coursemates", sub: "Daily challenges, live quiz rooms and weekly leagues" },
];

/**
 * Scholar's Circle pitch shown where the Daily Challenge travels: to guests on
 * the shared-link landing page, and to finishers on the results screen.
 * `variant="guest"` sells joining; `variant="finish"` sells making your own.
 */
export default function ChallengeAd({ variant = "finish", ctaLabel, onCta, secondaryLabel, onSecondary }) {
  const guest = variant === "guest";
  return (
    <section className="dc-ad" aria-label="About Scholar's Circle">
      <div className="dc-ad-glow" aria-hidden="true" />
      <div className="dc-ad-top">
        <AiOrb size={40} state="greeting" alive />
        <div>
          <div className="dc-ad-brand">SCHOLAR'S CIRCLE</div>
          <div className="dc-ad-tag">{guest ? "Free for every student" : "Your AI study partner"}</div>
        </div>
      </div>
      <h3 className="dc-ad-title">
        {guest ? "Turn your notes into a rank-climbing habit." : "Loved that? Now make one from your own notes."}
      </h3>
      <ul className="dc-ad-list">
        {PERKS.map(({ Icon, title, sub }) => (
          <li key={title}>
            <span className="dc-ad-ic"><Icon size={17} strokeWidth={2.2} /></span>
            <span><b>{title}</b><i>{sub}</i></span>
          </li>
        ))}
      </ul>
      <button className="exr-btn primary big dc-ad-cta" onClick={onCta}>
        {ctaLabel || (guest ? "Join free" : "Open Scholar's Circle")} <ArrowRight size={16} strokeWidth={2.6} />
      </button>
      {secondaryLabel && (
        <button className="dc-ad-sec" onClick={onSecondary}>{secondaryLabel}</button>
      )}
    </section>
  );
}
