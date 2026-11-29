// Per-folder file pins — localStorage, device-local. Pins are personal and
// ephemeral (exam-week ordering), so no server sync for v1.
// Shape: { [folderId]: [resourceId, ...] } — array order is pin order.

const KEY = "mc_file_pins";

function read() {
  try { return JSON.parse(localStorage.getItem(KEY) || "{}"); } catch { return {}; }
}

function write(data) {
  try { localStorage.setItem(KEY, JSON.stringify(data)); } catch {}
}

export function getPins(folderId) {
  if (!folderId) return [];
  const all = read();
  return Array.isArray(all[folderId]) ? all[folderId] : [];
}

export function isPinned(folderId, resourceId) {
  return getPins(folderId).includes(resourceId);
}

// Returns the new pin list for the folder.
export function togglePin(folderId, resourceId) {
  if (!folderId || !resourceId) return [];
  const all = read();
  const list = Array.isArray(all[folderId]) ? [...all[folderId]] : [];
  const idx = list.indexOf(resourceId);
  if (idx >= 0) list.splice(idx, 1);
  else list.unshift(resourceId); // newest pin first
  all[folderId] = list;
  write(all);
  return list;
}

// Drop ids that no longer exist in the folder — keeps storage honest.
export function prunePins(folderId, validIds) {
  const all = read();
  const list = Array.isArray(all[folderId]) ? all[folderId] : [];
  const pruned = list.filter((id) => validIds.has(id));
  if (pruned.length !== list.length) {
    all[folderId] = pruned;
    write(all);
  }
  return pruned;
}
