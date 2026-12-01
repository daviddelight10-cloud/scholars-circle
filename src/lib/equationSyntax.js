// Equation/symbolic answers can't be typed fairly — subscripts, arrows and
// operators aren't on a phone keyboard, and lenient text matching grades
// spacing variants of the same equation inconsistently. Questions whose
// correct answer carries equation syntax should always serve as choices.
export function hasEquationSyntax(text) {
  const t = text || '';
  if (!t) return false;
  if (/\$[^$]+\$|\\[a-zA-Z]{2,}|\^\{|_\{/.test(t)) return true;   // LaTeX markup
  if (/[₀-₉⁰-⁹²³¹ⁿ→←↔⇒⇐√π∞≈≠≤≥Σ∫Δ]/.test(t)) return true;             // unicode math symbols
  if (/[=×÷±]/.test(t)) return true;                              // equals / operators
  if (/\d\s*\+|\+\s*\d/.test(t) && /[A-Z][a-z]?/.test(t)) return true; // chem-style "2Na + Cl2"
  return false;
}
