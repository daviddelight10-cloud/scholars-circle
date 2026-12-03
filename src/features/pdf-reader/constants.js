// ── Theme palettes ────────────────────────────────────────────────────────────
export const THEMES = {
  // "light" — default. Warm paper + the app's ink/gold palette (the old
  // red accent was a leftover prototype color).
  light: {
    bg: "#F5F3EC", toolbar: "#FFFFFF", border: "#E2DED2", text: "#1B212D",
    muted: "#70767F", accent: "#B8770E", hover: "rgba(245,166,35,0.12)",
    inputBg: "#F3F1E9", chatBot: "#F0EDE4", thumbBg: "#FBFAF4",
    shadow: "rgba(var(--app-glass-rgb),0.14)", chipBg: "#EBE8DE",
  },
  // "dark" — the app's canonical warm black + gold. The reader theme is
  // independent of the app theme (dark reader inside light app is legal), so
  // these are fixed values, not var(--app-*) references. The old navy/coral
  // palette (#1a1a2e / #e94560) was a prototype leftover.
  dark: {
    bg: "#0a0a0a", toolbar: "#141414", border: "rgba(255,255,255,0.12)", text: "#e8e8e8",
    muted: "#9a9a9a", accent: "#F5A623", hover: "rgba(245,166,35,0.12)",
    inputBg: "#1a1a1a", chatBot: "#141414", thumbBg: "#101010",
    shadow: "rgba(0,0,0,0.40)", chipBg: "#1c1c1c",
  },
  sepia: {
    bg: "#F5EFDD", toolbar: "#EFE8D3", border: "#DED2B0", text: "#3A3A3A",
    muted: "#6E6656", accent: "#8B5E34", hover: "rgba(139,94,52,0.10)",
    inputBg: "#EFE7CE", chatBot: "#EFE8D3", thumbBg: "#F8F2E1",
    shadow: "rgba(var(--app-glass-rgb),0.10)", chipBg: "#E9E0C4",
  },
};

// ── Highlighter pen colors ────────────────────────────────────────────────────
export const PEN_COLORS = [
  { name: "yellow", value: "rgba(255,235,59,0.35)" },
  { name: "green",  value: "rgba(76,175,80,0.35)" },
  { name: "pink",   value: "rgba(233,30,99,0.35)" },
  { name: "blue",   value: "rgba(33,150,243,0.35)" },
  { name: "orange", value: "rgba(255,152,0,0.35)" },
];

// ── Chrome palette (dark-glass UI from HTML prototype) ───────────────────────
export const CHROME = {
  ink:    "var(--app-bg)",
  ink2:   "var(--app-surface)",
  ink3:   "#1B212D",
  blue:   "#4F8EF7",
  gold:   "#F5A623",
  coral:  "#FF5470",
  green:  "#3DD68C",
  textDim:   "var(--app-tint-strong)",
  textMid:   "var(--app-tint-strong)",
  hair:      "var(--app-tint-med)",
};

// ── Annotate popover: pen ink colors ─────────────────────────────────────────
export const INK_COLORS = [
  { name: "ink",    value: "#1B212D" },
  { name: "blue",   value: "#4F8EF7" },
  { name: "coral",  value: "#FF5470" },
  { name: "green",  value: "#3DD68C" },
];

// ── Annotate popover: highlighter colors ─────────────────────────────────────
export const HIGHLIGHT_COLORS = [
  { name: "yellow", value: "rgba(255,211,77,0.4)" },
  { name: "green",  value: "rgba(126,224,138,0.4)" },
  { name: "pink",   value: "rgba(255,136,172,0.4)" },
  { name: "blue",   value: "rgba(123,176,255,0.4)" },
];

export const PEN_WIDTHS = [1.5, 2.5, 4];
export const HIGHLIGHT_WIDTHS = [10, 16, 24];
