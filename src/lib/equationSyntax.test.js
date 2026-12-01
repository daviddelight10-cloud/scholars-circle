import { describe, it, expect } from "vitest";
import { hasEquationSyntax } from "./equationSyntax.js";

describe("hasEquationSyntax", () => {
  it("flags LaTeX markup", () => {
    expect(hasEquationSyntax("$x^2 + y^2$")).toBe(true);
    expect(hasEquationSyntax("\\frac{a}{b}")).toBe(true);
    expect(hasEquationSyntax("x^{2}")).toBe(true);
    expect(hasEquationSyntax("H_{2}O")).toBe(true);
  });

  it("flags unicode math symbols", () => {
    expect(hasEquationSyntax("H₂SO₄")).toBe(true);
    expect(hasEquationSyntax("2Na + Cl₂ → 2NaCl")).toBe(true);
    expect(hasEquationSyntax("x²")).toBe(true);
    expect(hasEquationSyntax("πr²")).toBe(true);
  });

  it("flags operators and equals signs", () => {
    expect(hasEquationSyntax("x = 5")).toBe(true);
    expect(hasEquationSyntax("pH = 7.4")).toBe(true);
    expect(hasEquationSyntax("3 × 10⁸ m/s")).toBe(true);
    expect(hasEquationSyntax("±0.5")).toBe(true);
  });

  it("keeps plain typeable answers typeable", () => {
    expect(hasEquationSyntax("myocardial infarction")).toBe(false);
    expect(hasEquationSyntax("7")).toBe(false);
    expect(hasEquationSyntax("5.2")).toBe(false);
    expect(hasEquationSyntax("mitochondria")).toBe(false);
    expect(hasEquationSyntax("38°C")).toBe(false);
    expect(hasEquationSyntax("")).toBe(false);
    expect(hasEquationSyntax(null)).toBe(false);
  });
});
