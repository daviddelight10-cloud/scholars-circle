// Shared floating-popup shell for the reader's context surfaces — the
// page-hold action menu, the text-selection toolbar, the define card.
// One visual language: same surface, border, shadow, and a springy
// scale-in entrance keyed to the touch point via transform-origin.
//
// Positioning stays with the caller (each popup anchors differently) —
// pass it through `style`. The entrance animates the standalone `scale`
// property so it never fights the caller's positioning `transform`.
export default function PopCard({ T, origin = "bottom center", style, children }) {
  return (
    <div
      style={{
        position: "fixed",
        zIndex: 300,
        background: T.toolbar,
        border: `1px solid ${T.border}`,
        borderRadius: 14,
        boxShadow: `0 10px 32px ${T.shadow}`,
        transformOrigin: origin,
        animation: "sc-pop-in 0.19s cubic-bezier(0.34, 1.4, 0.64, 1) both",
        ...style,
      }}
      onMouseDown={(e) => e.preventDefault()}
      onPointerDown={(e) => e.stopPropagation()}
      onTouchStart={(e) => e.stopPropagation()}
    >
      {children}
    </div>
  );
}
