// Minimal inline markdown — **bold** and *italic* only, everything else literal.
import { createElement, Fragment } from "react";

export function mdInline(text) {
  const src = String(text ?? "");
  if (!src) return null;
  const parts = [];
  let key = 0;
  const re = /\*\*([^*]+)\*\*|\*([^*]+)\*/g;
  let last = 0, m;
  while ((m = re.exec(src))) {
    if (m.index > last) parts.push(src.slice(last, m.index));
    if (m[1] != null) parts.push(createElement("strong", { key: key++ }, m[1]));
    else parts.push(createElement("em", { key: key++ }, m[2]));
    last = m.index + m[0].length;
  }
  if (last < src.length) parts.push(src.slice(last));
  return createElement(Fragment, null, ...parts);
}
