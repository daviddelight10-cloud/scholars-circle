// Scholar agent API — consumes the tool-calling /scholar/chat SSE stream.
//
// Server event shapes:
//   { type:"status", text }            — live tool progress ("Searching…")
//   { type:"cards", materials?, actions? } — interactive cards to render
//   { type:"token", text }             — final-answer delta
//   { type:"done" } / { type:"error", message }
//
// Returns { text, materials, actions } — materials/actions accumulate across
// every cards event in the session; text is the full assembled answer.

import { API_BASE } from "./constants.js";

export async function scholarChat({ message, history, mood, tutorMode, dataSaver, partial }, { onToken, onStatus, onCards, signal } = {}) {
  const authData = JSON.parse(localStorage.getItem("scholars-circle-auth") || "{}");
  const token = authData.authToken;
  const headers = { "Content-Type": "application/json" };
  if (token) headers["Authorization"] = `Bearer ${token}`;

  const ctl = new AbortController();
  const timeout = setTimeout(() => ctl.abort(new DOMException("Timed out", "TimeoutError")), 120000);
  if (signal) {
    if (signal.aborted) ctl.abort(signal.reason);
    else signal.addEventListener("abort", () => ctl.abort(signal.reason), { once: true });
  }
  const dropped = (partialText) => {
    const e = new Error("Connection dropped mid-answer.");
    e.dropped = true;
    e.partial = partialText;
    return e;
  };
  const stoppedError = () => {
    const e = new Error("Generation stopped.");
    e.stoppedByUser = true;
    return e;
  };

  let res;
  try {
    res = await fetch(`${API_BASE}/scholar/chat`, {
      method: "POST",
      headers,
      credentials: "include",
      body: JSON.stringify({ message, history, mood, tutorMode, dataSaver, partial }),
      signal: ctl.signal,
    });
  } catch (netErr) {
    clearTimeout(timeout);
    if (signal?.aborted) throw stoppedError();
    if (netErr.name === "TimeoutError" || netErr.name === "AbortError") {
      throw new Error("Scholar timed out. Please try again.");
    }
    throw new Error("Network error reaching Scholar. Please check your connection.");
  }

  const contentType = res.headers.get("content-type") || "";
  if (!res.ok || !contentType.includes("text/event-stream")) {
    clearTimeout(timeout);
    let data = {};
    try { data = await res.json(); } catch {}
    if (res.status === 429) {
      window.dispatchEvent(new CustomEvent("sc-open-premium"));
      const err = new Error(data?.error || "Daily AI limit reached. Upgrade for unlimited access!");
      err.isLimitError = true;
      throw err;
    }
    throw new Error(data?.error || `Scholar error (${res.status})`);
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buf = "";
  let raw = "";
  const materials = [];
  const actions = [];
  const seenMaterialIds = new Set();
  let failed = null;
  let sawDone = false;

  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      let idx;
      while ((idx = buf.indexOf("\n\n")) >= 0) {
        const eventBlock = buf.slice(0, idx);
        buf = buf.slice(idx + 2);
        for (const line of eventBlock.split("\n")) {
          if (!line.startsWith("data:")) continue;
          const payload = line.slice(5).trim();
          if (!payload) continue;
          let evt;
          try { evt = JSON.parse(payload); } catch { continue; }
          if (evt.type === "token") {
            raw += evt.text || "";
            onToken?.(raw);
          } else if (evt.type === "status") {
            onStatus?.(evt.text || "");
          } else if (evt.type === "cards") {
            for (const m of evt.materials || []) {
              if (m?.id && !seenMaterialIds.has(m.id)) {
                seenMaterialIds.add(m.id);
                materials.push(m);
              }
            }
            for (const a of evt.actions || []) actions.push(a);
            onCards?.(evt);
          } else if (evt.type === "done") {
            sawDone = true;
          } else if (evt.type === "error") {
            failed = new Error(evt.message || "Scholar stream failed.");
          }
        }
      }
      if (failed) throw failed;
    }
  } catch (streamErr) {
    clearTimeout(timeout);
    if (signal?.aborted) throw stoppedError();
    if (streamErr === failed) throw streamErr;
    // Connection died mid-answer (tunnel, lift, network switch) — hand back
    // what we have so the caller can offer a seamless resume.
    if (raw.length > 20) throw dropped(raw);
    if (streamErr.name === "AbortError" || streamErr.name === "TimeoutError") {
      throw new Error("Scholar timed out. Please try again.");
    }
    throw streamErr;
  }
  clearTimeout(timeout);
  if (!sawDone && raw.length > 20) throw dropped(raw);
  if (!raw && !materials.length && !actions.length) throw new Error("Scholar returned an empty response.");
  return { text: raw, materials, actions };
}

// ── Persistence, memory, feedback ─────────────────────────────────────────
async function call(path, { method = "GET", body } = {}) {
  const authData = JSON.parse(localStorage.getItem("scholars-circle-auth") || "{}");
  const headers = { "Content-Type": "application/json" };
  if (authData.authToken) headers["Authorization"] = `Bearer ${authData.authToken}`;
  const res = await fetch(`${API_BASE}/scholar${path}`, { method, headers, credentials: "include", body: body ? JSON.stringify(body) : undefined });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data?.error || `Request failed (${res.status})`);
  return data;
}

export const loadChatHistory = () => call("/chat-history").then((d) => d.messages || []);
export const saveChatHistory = (messages) => call("/chat-history", { method: "PUT", body: { messages } });
export const listConversations = () => call("/conversations").then((d) => d.conversations || []);
export const createConversation = () => call("/conversations", { method: "POST" });
export const loadConversation = (id) => call(`/conversations/${id}`);
export const saveConversation = (id, messages) => call(`/conversations/${id}`, { method: "PUT", body: { messages } });
export const deleteConversation = (id) => call(`/conversations/${id}`, { method: "DELETE" });
export const getScholarMemory = () => call("/memory");
export const setScholarStyle = (patch) => call("/memory/style", { method: "PUT", body: patch });
export const forgetScholarMemory = () => call("/memory", { method: "DELETE" });
export const sendScholarFeedback = (payload) => call("/feedback", { method: "POST", body: payload });
export const getOfflinePack = () => call("/offline-pack");
