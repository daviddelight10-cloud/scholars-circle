// Doc Tutor API client — whole-document courses.
import { API_BASE } from "../../../lib/constants.js";

function headers() {
  const authData = JSON.parse(localStorage.getItem("scholars-circle-auth") || "{}");
  const h = { "Content-Type": "application/json" };
  if (authData.authToken) h["Authorization"] = `Bearer ${authData.authToken}`;
  return h;
}

async function call(path, { method = "GET", body } = {}) {
  const res = await fetch(`${API_BASE}/doc-tutor${path}`, {
    method,
    headers: headers(),
    credentials: "include",
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(data?.error || `Request failed (${res.status})`);
    err.code = data?.code;
    err.status = res.status;
    throw err;
  }
  return data;
}

export const startCourse = (resourceId) => call("/course", { method: "POST", body: { resourceId } });
export const getCourse = (courseId) => call(`/course/${courseId}`);
export const listenChapter = (chapterId) => call(`/chapter/${chapterId}/listen`, { method: "POST" });
export const getChapterAudio = (chapterId) => call(`/chapter/${chapterId}/audio`);
export const saveChapterFlashcards = (chapterId, resourceId) => call(`/chapter/${chapterId}/flashcards`, { method: "POST", body: { resourceId } });
export const reportCourse = (courseId, reason, note) => call(`/course/${courseId}/report`, { method: "POST", body: { reason, note } });
export const logCourseEvent = (courseId, kind, chapterIdx) =>
  call(`/course/${courseId}/event`, { method: "POST", body: { kind, chapterIdx } }).catch(() => null);
