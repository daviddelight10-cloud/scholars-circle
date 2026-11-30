import { API_BASE } from "../../lib/constants.js";
import { authFetch } from "../../lib/authToken.js";

async function req(path, { method = "GET", body } = {}) {
  const r = await authFetch(`${API_BASE}${path}`, {
    method,
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(data.error || `Request failed (${r.status})`);
  return data;
}

/** One aggregated read: live lobbies, open group challenges, my daily, duels. */
export async function getArenaSummary() {
  const r = await authFetch(`${API_BASE}/api/arena/summary`);
  if (!r.ok) throw new Error(`arena summary ${r.status}`);
  return r.json();
}

/** People you can challenge — follows + same-university scholars, or search. */
export function searchPeers(q = "") {
  return req(`/api/messages/peers?q=${encodeURIComponent(q)}`);
}

/** Challenge someone to a live 1v1 on an MCQ practice set. */
export function createDuel(opponentId, mcqResourceId) {
  return req("/api/arena/duel", { method: "POST", body: { opponentId, mcqResourceId } });
}

export function declineDuel(duelId) {
  return req(`/api/arena/duel/${duelId}/decline`, { method: "POST" });
}

export function getMyDuels() {
  return req("/api/arena/duel/mine");
}

export function getStreakPair() {
  return req("/api/arena/streakpair");
}
export function inviteStreakPair(userId) {
  return req("/api/arena/streakpair/invite", { method: "POST", body: { userId } });
}
export function respondStreakPair(pairId, accept) {
  return req("/api/arena/streakpair/respond", { method: "POST", body: { pairId, accept } });
}
export function endStreakPair(pairId) {
  return req("/api/arena/streakpair/end", { method: "POST", body: { pairId } });
}

export function getInbox() {
  return req("/api/arena/inbox");
}
export function markInboxRead() {
  return req("/api/arena/inbox/read", { method: "POST" });
}

export function nudgeStreakPair(pairId) {
  return req("/api/arena/streakpair/nudge", { method: "POST", body: { pairId } });
}

// People — search, follow, follower/following lists
export function searchPeople(q = "") {
  return req(`/api/people?q=${encodeURIComponent(q)}`);
}
export function listPeople(type, userId = "me") {
  return req(`/api/people/list?type=${type}&userId=${userId}`);
}
export function getPeopleCounts() {
  return req("/api/people/counts");
}
