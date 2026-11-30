import { useEffect, useState } from "react";
import { Sun, Moon } from "lucide-react";
import { getResolvedTheme, setAppearancePref } from "../../lib/theme.js";

// Small floating pill on the home screen — one tap flips light/dark.
// Uses the existing appearance engine (persistence + data-theme + event),
// so everything downstream (PdfReader, sheets, community) follows at once.
export default function ThemePill() {
  const [resolved, setResolved] = useState(() => {
    try { return getResolvedTheme(); } catch { return "dark"; }
  });

  useEffect(() => {
    const onChange = (e) => setResolved(e.detail?.resolved || "dark");
    window.addEventListener("sc:theme-change", onChange);
    return () => window.removeEventListener("sc:theme-change", onChange);
  }, []);

  const dark = resolved === "dark";
  return (
    <button
      type="button"
      className="hm-themepill"
      aria-label={dark ? "Switch to light mode" : "Switch to dark mode"}
      title={dark ? "Light mode" : "Dark mode"}
      onClick={() => setAppearancePref(dark ? "light" : "dark")}
    >
      <span className={`hm-themepill-ic${dark ? " moon" : ""}`} aria-hidden="true">
        {dark ? <Moon size={15} strokeWidth={2.2} /> : <Sun size={15} strokeWidth={2.2} />}
      </span>
    </button>
  );
}
