import { API_BASE } from "../../lib/constants.js";

function headers(token) {
  return { "Content-Type": "application/json", Authorization: `Bearer ${token}` };
}

/** One aggregated read: live lobbies, open group challenges, my daily, duels. */
export async function getArenaSummary(token) {
  const r = await fetch(`${API_BASE}/arena/summary`, { headers: headers(token) });
  if (!r.ok) throw new Error(`arena summary ${r.status}`);
  return r.json();
}
