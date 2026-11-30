/** Jump into studying from anywhere — Home owns the review/space routing. */
export function practiceNow(openTab) {
  window.__sc_pending_practice = true;
  window.dispatchEvent(new Event("sc-practice-now"));
  openTab?.("today");
}
