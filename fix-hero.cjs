const fs = require('fs');
const p = 'src/features/research-hub/PracticeSheet.jsx';
let s = fs.readFileSync(p, 'utf8');

// accept props
s = s.replace('  onJoinLive,\n  onSaveMaterial,\n}) {', '  onJoinLive,\n  onSaveMaterial,\n  dueByResource = {},\n  onSpacedReview,\n}) {');

const anchor = '  let hero;\n  if (!mcq) {';
const m = s.match(anchorRe); if (!m) { console.log('ANCHOR MISS'); process.exit(1); }

const inject = `  // Due-for-recall items for this file — review items key off the document
  // itself, its generated variants, or per-user decks, so collect every id.
  const dueInfo = (() => {
    if (!file) return { count: 0, ids: [] };
    const ids = [file.id];
    for (const v of Object.values(file.variants || {})) if (v?.id) ids.push(v.id);
    let count = 0;
    for (const id of ids) count += dueByResource[id] || 0;
    return { count, ids };
  })();

  // Memory commitments coming due outrank every other next step — a file
  // with due items is not a document, it's a recall appointment.
  let hero;
  if (dueInfo.count > 0 && onSpacedReview) {
    hero = {
      key: "recall",
      name: dueInfo.count + " due for recall",
      badge: "Memory fading",
      sub: "Catch these now and they stick for weeks — skip and they slip further",
      cta: "Review due now",
      icon: <IcoBolt size={21} />,
      run: () => onSpacedReview(dueInfo.ids),
      recall: true,
    };
  } else if (!mcq) {`;
s = s.replace(m[0], inject);
fs.writeFileSync(p, s);
console.log('props:', s.includes('dueByResource = {},'), 'hero:', s.includes('due for recall'), 'chain:', s.includes('} else if (!mcq) {'));
