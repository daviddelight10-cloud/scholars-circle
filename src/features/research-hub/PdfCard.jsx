import { memo, useCallback } from "react";
import McIcon from "./McIcon.jsx";
import AvatarMark from "../../components/AvatarMark.jsx";
import { getPdfReadingProgress } from "../../lib/researchUtils.js";

function formatDate(dateStr) {
  if (!dateStr) return null;
  const d = new Date(dateStr);
  if (isNaN(d.getTime())) return null;
  return d.toLocaleDateString(undefined, { month: "short", day: "numeric" });
}

function freshnessTag(resource) {
  const created = new Date(resource.createdAt || 0).getTime();
  if (!created) return null;
  const days = Math.floor((Date.now() - created) / 86400000);
  if (days <= 30) return { cls: "fresh", label: `Updated ${days <= 0 ? "today" : `${days}d ago`}` };
  if (days > 365) {
    const years = Math.floor(days / 365);
    return { cls: "stale", label: `${years} year${years > 1 ? "s" : ""} old` };
  }
  return null;
}

/**
 * Community PDF card — compact two-row layout.
 * Row 1: tile + title/subline + ⋮ actions. Row 2: uploader identity
 * (tappable → profile sheet, same as folder cards) + save pill.
 * Facts (date, views) fold into the uploader line as muted meta.
 */
function PdfCard({
  resource,
  isBookmarked,
  bookmarkBusy,
  onOpen,
  onToggleBookmark,
  onOpenActions,
  onOpenProfile,
  isUserUni,
}) {
  const progress = getPdfReadingProgress(resource.fileUrl);
  const fresh = freshnessTag(resource);
  const saveCount = resource._count?.bookmarks ?? 0;
  const dateLabel = formatDate(resource.createdAt);

  const uploader = resource.uploader || {};
  const isLecturer = uploader.role === "LECTURER" || uploader.role === "TEACHER";
  const isVerified = isLecturer && (uploader.lecturerProfile?.isVerified !== false);
  const displayName = uploader.lecturerProfile?.fullName || uploader.userProfile?.fullName || uploader.username || null;
  const accent = isLecturer ? "acc-lec" : isUserUni ? "acc-uni" : "";

  const stop = useCallback((e) => e.stopPropagation(), []);

  return (
    <div className={`mc-p-card ${accent}`} onClick={() => onOpen(resource)}>
      <div className="mc-p-top">
        <div className="mc-tile pdf">
          <McIcon name="filetext" />
        </div>
        <div className="mc-p-main">
          <h3>{resource.title}</h3>
          <div className="mc-p-subline">
            {resource.subject && <span className="mc-subj">{resource.subject}</span>}
            {resource.university?.name && <span className="mc-src">{resource.university.name}</span>}
            {fresh && <span className={`mc-tag ${fresh.cls}`}>{fresh.label}</span>}
            {(resource.tags || []).slice(0, 2).map((t) => (
              <span key={t} className={`mc-tag${t === "past-question" ? " mc-tag-pq" : " mc-tag-t"}`}>
                {t === "past-question" ? "📋 " : ""}{t}
              </span>
            ))}
            {resource.isPremium && <span className="mc-fmt">PREMIUM</span>}
          </div>
        </div>
        {onOpenActions && (
          <button
            className="mc-c-more"
            title="More"
            onClick={(e) => { e.stopPropagation(); onOpenActions(resource); }}
          >
            <McIcon name="more" />
          </button>
        )}
      </div>

      <div className="mc-p-foot">
        {displayName && onOpenProfile ? (
          <>
            <button className="mc-ava-btn" onClick={(e) => { stop(e); onOpenProfile(uploader); }} title={`View ${displayName}`}>
              <span className="mc-ava-wrap">
                {uploader.userProfile?.avatar
                  ? <AvatarMark avatar={uploader.userProfile.avatar} name={displayName} size={22} className="mc-ava" style={{ background: "unset" }} />
                  : <span className="mc-ava sm">{displayName.charAt(0).toUpperCase()}</span>}
                {isVerified && (
                  <span className="mc-mini-v"><McIcon name="verify" /></span>
                )}
              </span>
            </button>
            <button className="mc-who" onClick={(e) => { stop(e); onOpenProfile(uploader); }}>
              <span className="mc-by-name">{displayName}</span>
            </button>
          </>
        ) : displayName ? (
          <span className="mc-by-name">{displayName}</span>
        ) : null}
        <span className="mc-p-meta">
          <span className="mc-stat"><McIcon name="eye" />{resource.viewCount || 0}</span>
          {dateLabel && <span className="mc-p-date">{dateLabel}</span>}
        </span>
        <span className="mc-spacer" />
        {onToggleBookmark && (
          <button
            className={`mc-bmk${isBookmarked ? " on" : ""}`}
            disabled={bookmarkBusy}
            title={isBookmarked ? "Remove bookmark" : "Bookmark"}
            onClick={(e) => { e.stopPropagation(); if (!bookmarkBusy) onToggleBookmark(resource); }}
          >
            <McIcon name={isBookmarked ? "check" : "bookmark"} filled={isBookmarked} />
            <span>{isBookmarked ? "Saved" : "Save"}{saveCount > 0 ? ` · ${saveCount}` : ""}</span>
          </button>
        )}
      </div>

      {progress && (
        <div className="mc-p-progress">
          <div className="mc-p-bar">
            <div className={`mc-p-fill${progress.done ? " done" : ""}`} style={{ width: `${progress.pct}%` }} />
          </div>
          <span className={`mc-p-pct${progress.done ? " done" : ""}`}>
            {progress.done ? "✓ Completed" : `${progress.pct}% read`}
          </span>
        </div>
      )}
    </div>
  );
}

export default memo(PdfCard);
