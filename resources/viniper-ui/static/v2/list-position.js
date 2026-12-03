// Save a selector rather than a DOM node: refreshing a list may replace its rows.
export function captureListPosition(page, selector, neighbor = "") {
  const row = selector ? page.querySelector(selector) : null;
  return { selector, neighbor, scrollTop: page.scrollTop, rowTop: row?.getBoundingClientRect().top };
}

export function restoreListPosition(page, position, fallback) {
  const row = (position?.selector && page.querySelector(position.selector))
    || (position?.neighbor && page.querySelector(position.neighbor));
  page.scrollTop = position?.scrollTop ?? 0;
  if (row && position.rowTop !== undefined) {
    page.scrollTop += row.getBoundingClientRect().top - position.rowTop;
  }
  (row || fallback).focus({ preventScroll: true });
}
