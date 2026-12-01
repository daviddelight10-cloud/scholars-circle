import { useMemo } from "react";
import { renderInlineMath } from "../lib/mathRender.js";

// Lightweight inline-math renderer for quiz questions and options — renders
// $...$ / $$...$$ segments as KaTeX, passes everything else through as escaped
// text. Use anywhere question content may contain equations. Falls back to
// plain text when there's no math (zero cost for the common case).
export default function MathText({ children, as: Tag = "span", className, style }) {
  const html = useMemo(() => renderInlineMath(children), [children]);
  const plain = String(children ?? "");
  if (!plain.includes("$")) return <Tag className={className} style={style}>{plain}</Tag>;
  return <Tag className={className} style={style} dangerouslySetInnerHTML={{ __html: html }} />;
}
