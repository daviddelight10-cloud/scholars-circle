import { API_BASE } from "./constants.js";
import { authFetch } from "./authToken.js";

// ─── Folders CRUD ────────────────────────────────────────────────────

export async function listFolders() {
  const res = await authFetch(`${API_BASE}/api/folders`);
  if (!res.ok) throw new Error("Failed to load folders");
  return res.json();
}

export async function listCommunityFolders(search) {
  const url = search
    ? `${API_BASE}/api/folders/community?search=${encodeURIComponent(search)}`
    : `${API_BASE}/api/folders/community`;
  const res = await authFetch(url);
  if (!res.ok) throw new Error("Failed to load community folders");
  return res.json();
}

export async function createFolder(data) {
  const res = await authFetch(`${API_BASE}/api/folders`, {
    method: "POST",
    body: JSON.stringify(data),
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    throw new Error(err.error || "Failed to create folder");
  }
  return res.json();
}

export async function getFolder(id) {
  const res = await authFetch(`${API_BASE}/api/folders/${id}`);
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    const e = new Error(err.error || "Failed to load folder");
    e.deleted = !!err.deleted;
    throw e;
  }
  return res.json();
}

export async function getFolderByShareToken(shareToken) {
  const res = await authFetch(`${API_BASE}/api/folders/shared/${shareToken}`);
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    const e = new Error(err.error || "Failed to load shared folder");
    e.deleted = !!err.deleted;
    throw e;
  }
  return res.json();
}

export async function updateFolder(id, data) {
  const res = await authFetch(`${API_BASE}/api/folders/${id}`, {
    method: "PATCH",
    body: JSON.stringify(data),
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    throw new Error(err.error || "Failed to update folder");
  }
  return res.json();
}

export async function deleteFolder(id) {
  const res = await authFetch(`${API_BASE}/api/folders/${id}`, {
    method: "DELETE",
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    throw new Error(err.error || "Failed to delete folder");
  }
  return res.json();
}

// ─── Recycle bin (soft delete, 30-day retention) ─────────────────────

export async function getRecycleBin() {
  const res = await authFetch(`${API_BASE}/api/folders/recycle-bin`);
  if (!res.ok) throw new Error("Failed to load recycle bin");
  return res.json();
}

export async function restoreFolder(id) {
  const res = await authFetch(`${API_BASE}/api/folders/${id}/restore`, {
    method: "POST",
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    throw new Error(err.error || "Failed to restore folder");
  }
  return res.json();
}

export async function purgeFolder(id) {
  const res = await authFetch(`${API_BASE}/api/folders/${id}/purge`, {
    method: "DELETE",
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    throw new Error(err.error || "Failed to delete folder forever");
  }
  return res.json();
}

// ─── Folder Bookmarks ─────────────────────────────────────────────────

export async function bookmarkFolder(folderId) {
  const res = await authFetch(`${API_BASE}/api/folders/${folderId}/bookmark`, {
    method: "POST",
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    throw new Error(err.error || "Failed to bookmark folder");
  }
  return res.json();
}

export async function unbookmarkFolder(folderId) {
  const res = await authFetch(`${API_BASE}/api/folders/${folderId}/bookmark`, {
    method: "DELETE",
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    throw new Error(err.error || "Failed to remove folder bookmark");
  }
  return res.json();
}

// Set the caller's personal course code on a bookmarked folder
export async function updateFolderBookmark(folderId, courseCode) {
  const res = await authFetch(`${API_BASE}/api/folders/${folderId}/bookmark`, {
    method: "PATCH",
    body: JSON.stringify({ courseCode }),
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    throw new Error(err.error || "Failed to set course code");
  }
  return res.json();
}

// ─── Archive (own or saved folders — hides from review, keeps data) ──

export async function archiveFolder(folderId) {
  const res = await authFetch(`${API_BASE}/api/folders/${folderId}/archive`, { method: "POST" });
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    throw new Error(err.error || "Failed to archive folder");
  }
  return res.json();
}

export async function unarchiveFolder(folderId) {
  const res = await authFetch(`${API_BASE}/api/folders/${folderId}/archive`, { method: "DELETE" });
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    throw new Error(err.error || "Failed to unarchive folder");
  }
  return res.json();
}

export async function getArchiveSuggestions() {
  const res = await authFetch(`${API_BASE}/api/folders/archive-suggestions`);
  if (!res.ok) return { suggestions: [] };
  return res.json();
}

// Move a material into a space (or loose when folderId is null)
export async function moveResource(resourceId, folderId) {
  const res = await authFetch(`${API_BASE}/api/resources/${resourceId}/move`, {
    method: "POST",
    body: JSON.stringify({ folderId }),
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    throw new Error(err.error || "Failed to move material");
  }
  return res.json();
}

// ─── Pending Contributions (staff only) ──────────────────────────────

export async function getPendingResources(folderId) {
  const res = await authFetch(`${API_BASE}/api/folders/${folderId}/pending`);
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    throw new Error(err.error || "Failed to load pending resources");
  }
  return res.json();
}

// Batch move/delete — one round trip, server loops internally.
// Returns { results: {id: "ok"|"skipped"|"error"}, done, skipped }.
export async function batchResources(ids, action, folderId = null, extra = {}) {
  const res = await authFetch(`${API_BASE}/api/resources/batch`, {
    method: "POST",
    body: JSON.stringify({ ids, action, folderId, ...extra }),
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    throw new Error(err.error || `Batch ${action} failed`);
  }
  return res.json();
}

// Edit resource metadata — currently used for tags.
export async function updateResource(resourceId, fields) {
  const res = await authFetch(`${API_BASE}/api/resources/${resourceId}`, {
    method: "PATCH",
    body: JSON.stringify(fields),
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    throw new Error(err.error || "Failed to update material");
  }
  return res.json();
}

// Rename or delete a section inside a folder — server rewrites both the
// resource rows and the folder's sectionOrder in one request.
export async function manageFolderSection(folderId, payload) {
  const res = await authFetch(`${API_BASE}/api/folders/${folderId}/sections`, {
    method: "POST",
    body: JSON.stringify(payload),
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    throw new Error(err.error || "Failed to update section");
  }
  return res.json();
}
