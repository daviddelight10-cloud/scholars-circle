// Shared math rendering — KaTeX with a unicode-flattened fallback for
// malformed LaTeX. Extracted from MarkdownText so quiz runners can render
// equation text without pulling in the full markdown pipeline.
import katex from "katex";
import "katex/dist/katex.min.css";

export function escapeHtml(s) {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

export function renderMath(match, display) {
  let expr = match;
  if (expr.startsWith("$$")) expr = expr.slice(2, -2);
  else if (expr.startsWith("$")) expr = expr.slice(1, -1);
  expr = expr.trim();

  try {
    const html = katex.renderToString(expr, { displayMode: display, throwOnError: true, output: "html" });
    return display
      ? `<div style="text-align:center;margin:8px 0;color:__MATH_COLOR__">${html}</div>`
      : `<span style="color:__MATH_COLOR__">${html}</span>`;
  } catch {
    // Malformed LaTeX → fall through to the unicode-flattened fallback.
  }

  const replacements = [
    [/\\frac\{([^}]+)\}\{([^}]+)\}/g, "($1)/($2)"],
    [/\\sqrt\{([^}]+)\}/g, "√($1)"],
    [/\\sqrt/g, "√"],
    [/\\times/g, "×"],
    [/\\div/g, "÷"],
    [/\\pm/g, "±"],
    [/\\mp/g, "∓"],
    [/\\cdot/g, "·"],
    [/\\leq/g, "≤"],
    [/\\geq/g, "≥"],
    [/\\neq/g, "≠"],
    [/\\approx/g, "≈"],
    [/\\equiv/g, "≡"],
    [/\\rightarrow/g, "→"],
    [/\\leftarrow/g, "←"],
    [/\\Rightarrow/g, "⇒"],
    [/\\Leftarrow/g, "⇐"],
    [/\\leftrightarrow/g, "↔"],
    [/\\infty/g, "∞"],
    [/\\sum/g, "Σ"],
    [/\\prod/g, "Π"],
    [/\\int/g, "∫"],
    [/\\partial/g, "∂"],
    [/\\nabla/g, "∇"],
    [/\\Delta/g, "Δ"],
    [/\\delta/g, "δ"],
    [/\\alpha/g, "α"],
    [/\\beta/g, "β"],
    [/\\gamma/g, "γ"],
    [/\\theta/g, "θ"],
    [/\\lambda/g, "λ"],
    [/\\mu/g, "μ"],
    [/\\pi/g, "π"],
    [/\\rho/g, "ρ"],
    [/\\sigma/g, "σ"],
    [/\\tau/g, "τ"],
    [/\\phi/g, "φ"],
    [/\\omega/g, "ω"],
    [/\\Omega/g, "Ω"],
    [/\\degree/g, "°"],
    [/\\circ/g, "°"],
    [/\\cup/g, "∪"],
    [/\\cap/g, "∩"],
    [/\\subset/g, "⊂"],
    [/\\supset/g, "⊃"],
    [/\\in/g, "∈"],
    [/\\notin/g, "∉"],
    [/\\forall/g, "∀"],
    [/\\exists/g, "∃"],
    [/\\propto/g, "∝"],
    [/\\perp/g, "⊥"],
    [/\\parallel/g, "∥"],
    [/\\angle/g, "∠"],
    [/\\dot\{([^}]+)\}/g, "$1̇"],
    [/\\vec\{([^}]+)\}/g, "$1⃗"],
    [/\\overline\{([^}]+)\}/g, "$1̄"],
    [/\\hat\{([^}]+)\}/g, "$1̂"],
    [/\\text\{([^}]+)\}/g, "$1"],
    [/\\mathrm\{([^}]+)\}/g, "$1"],
    [/\\left\(/g, "("],
    [/\\right\)/g, ")"],
    [/\\left\[/g, "["],
    [/\\right\]/g, "]"],
    [/\\,/g, " "],
    [/\\!/g, " "],
    [/\\;/g, " "],
    [/\\quad/g, "  "],
    [/\\qquad/g, "    "],
    [/\^\{([^}]+)\}/g, "^($1)"],
    [/_\{([^}]+)\}/g, "_($1)"],
    [/\^([0-9a-zA-Z])/g, "^$1"],
    [/_([0-9a-zA-Z])/g, "_$1"],
  ];

  let result = expr;
  for (const [pattern, replacement] of replacements) {
    result = result.replace(pattern, replacement);
  }
  result = result.replace(/\\\\/g, "").replace(/\\/g, "");

  if (display) {
    return `<div style="text-align:center;margin:8px 0;font-size:15px;color:__MATH_COLOR__;font-family:'Cambria Math','STIX',serif">${escapeHtml(result)}</div>`;
  }
  return `<span style="font-family:'Cambria Math','STIX',serif;color:__MATH_COLOR__">${escapeHtml(result)}</span>`;
}

// Math-only inline rendering: escape, then render $$...$$ and $...$ segments.
// Returns an HTML string — no bold/italic/code processing (questions don't need it).
export function renderInlineMath(text) {
  let html = escapeHtml(String(text ?? ""));
  html = html.replace(/\$\$([^$]+)\$\$/g, (_, m) => renderMath("$$" + m + "$$", true));
  html = html.replace(/\$([^$\n]+)\$/g, (_, m) => renderMath("$" + m + "$", false));
  return html.replace(/__MATH_COLOR__/g, "inherit");
}
