// Spoken feedback for things that change on screen without moving focus
// ("Copied", "Confirmed", a search result count). The App renders one polite
// live region and registers itself here; anything can call announce().

let listener: ((message: string) => void) | null = null;

export function onAnnounce(fn: (message: string) => void) {
  listener = fn;
  return () => {
    if (listener === fn) listener = null;
  };
}

export function announce(message: string) {
  listener?.(message);
}

/** Move keyboard and screen-reader focus to an element that is not normally focusable (a heading, the main region). */
export function focusOn(selector: string) {
  requestAnimationFrame(() => {
    const el = document.querySelector<HTMLElement>(selector);
    if (!el) return;
    if (!el.hasAttribute('tabindex')) el.setAttribute('tabindex', '-1');
    el.focus();
  });
}

// A detail pane takes focus when the user opens it. It is also re-mounted when data reloads
// (a check of Canvas finishing), and must not take focus then: the user may be elsewhere.
let opened: string | null = null;
/** True the first time `key` is opened; false while the same one stays open. */
export function firstOpen(key: string) {
  if (opened === key) return false;
  opened = key;
  return true;
}
export const detailClosed = () => (opened = null);
