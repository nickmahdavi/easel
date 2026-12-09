// Plumbing for the browser checks (tests/browser/*.browser.ts).
//
// Built on tests/helpers.ts, unchanged: the same lock, mock Canvas on 4400, Easel on 4327 against
// `easel_test`, no model. This file adds: one `npm run build` per file, an installed Google Chrome
// driven through playwright-core (no browser download), a signed-in page, axe-core, and a place to
// write findings (tests/browser/results/*.json) and screenshots (tests/browser/screenshots/).
//
// Run from the repo root:
//   node --disable-warning=ExperimentalWarning --test "tests/browser/*.browser.ts"

import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { after, before } from 'node:test';
import { chromium, type Browser as Chrome, type BrowserContext, type Page } from 'playwright-core';
import { BASE, ROOT, suite, type Browser as Api, type Ctx } from '../helpers.ts';

export const HERE = import.meta.dirname;
export const SHOTS = resolve(HERE, 'screenshots');
export const RESULTS = resolve(HERE, 'results');
const AXE_SOURCE = readFileSync(createRequire(import.meta.url).resolve('axe-core/axe.min.js'), 'utf8');
export const AXE_TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'];

export type B = { ctx: Ctx; chrome: () => Chrome };

export function browserSuite(): B {
  const ctx = suite();
  let chrome: Chrome | null = null;
  before(async () => {
    mkdirSync(SHOTS, { recursive: true });
    mkdirSync(RESULTS, { recursive: true });
    if (process.env.EASEL_BROWSER_NO_BUILD !== '1') {
      try {
        execFileSync('npm', ['run', '-s', 'build'], { cwd: ROOT, stdio: 'pipe' });
      } catch (e: any) {
        // web/ is being edited while these run; a half-written file must not stop the audit if an older build exists.
        if (!existsSync(resolve(ROOT, 'web/dist/index.html'))) throw e;
        console.error(`WARNING: npm run build failed; using the existing web/dist.\n${String(e.stdout ?? '')}${String(e.stderr ?? '')}`.slice(0, 2000));
      }
    }
    chrome = await chromium.launch({ channel: 'chrome', headless: true });
  });
  after(async () => {
    await chrome?.close();
  });
  return { ctx, chrome: () => chrome! };
}

export type OpenOpts = { width?: number; height?: number; timezoneId?: string; hash?: string; intro?: 'dismiss' | 'keep'; clipboard?: boolean };

/** Marks every walkthrough as seen for this account. Tolerates the route not existing yet. Returns the HTTP status. */
export async function dismissIntro(api: Api): Promise<number> {
  const r = await api.post('/api/intro', { screen: 'all' });
  return r.status;
}

/** A new browser context (optionally signed in as `api`'s account) and a page at `hash`, loaded and settled. */
export async function open(b: B, api: Api | null, opts: OpenOpts = {}): Promise<{ page: Page; context: BrowserContext }> {
  if (api && opts.intro !== 'keep') await dismissIntro(api);
  const context = await b.chrome().newContext({
    viewport: { width: opts.width ?? 1280, height: opts.height ?? 900 },
    timezoneId: opts.timezoneId ?? 'America/New_York',
    locale: 'en-US',
    ...(opts.clipboard ? { permissions: ['clipboard-read', 'clipboard-write'] } : {}),
  });
  if (api?.cookie) await context.addCookies([{ name: 'easel_session', value: encodeURIComponent(api.cookie), url: BASE }]);
  const page = await context.newPage();
  await page.goto(`${BASE}/${opts.hash ?? ''}`);
  await settle(page);
  return { page, context };
}

/** Change the hash route in place and wait for the screen to settle. */
export async function go(page: Page, hash: string) {
  await page.evaluate((h) => {
    location.hash = h;
  }, hash);
  await settle(page);
}

/**
 * Wait until the screen has stopped changing: the DOM is the same for three samples 100 ms apart.
 * (Playwright's "networkidle" is not used: once a PDF or srcdoc frame is on the page it never arrives.)
 */
export async function settle(page: Page, maxMs = 4000) {
  const sample = () => page.evaluate(() => document.body.innerHTML.length + ':' + location.hash).catch(() => 'x');
  let last = await sample();
  let same = 0;
  for (const end = Date.now() + maxMs; Date.now() < end && same < 3; ) {
    await page.waitForTimeout(100);
    const now = await sample();
    same = now === last ? same + 1 : 0;
    last = now;
  }
  await page.evaluate(() => (document as any).fonts?.ready).catch(() => {});
}

/** If the first-use card is showing, press its "Skip". True when a card was found. */
export async function skipIntroCard(page: Page): Promise<boolean> {
  const card = page.locator('[data-intro]');
  if (!(await card.count())) return false;
  const skip = card.getByRole('button', { name: 'Skip' });
  if (await skip.count()) await skip.first().click();
  await page.waitForTimeout(100);
  return true;
}

export type Violation = { id: string; impact: string | null; help: string; tags: string[]; nodes: { target: string; html: string; summary: string }[] };

/**
 * axe-core, WCAG 2.0/2.1/2.2 A and AA rules, on the page as it stands.
 * `iframes: false`: the two frames the app uses (instructor HTML in a sandbox without scripts, and Chrome's PDF viewer)
 * cannot run axe, and waiting for them to answer costs many seconds a screen. Their contents are therefore NOT audited.
 */
export async function axe(page: Page): Promise<{ violations: Violation[]; incomplete: Violation[] }> {
  await page.evaluate(AXE_SOURCE);
  const raw: any = await page.evaluate(async (tags) => {
    return await (window as any).axe.run(document, { runOnly: { type: 'tag', values: tags }, iframes: false, resultTypes: ['violations', 'incomplete'] });
  }, AXE_TAGS);
  const slim = (list: any[]): Violation[] =>
    list.map((v) => ({
      id: v.id,
      impact: v.impact,
      help: v.help,
      tags: v.tags.filter((t: string) => /^wcag\d/.test(t)),
      nodes: v.nodes.map((n: any) => ({ target: n.target.flat().join(' >> '), html: n.html.slice(0, 300), summary: (n.failureSummary ?? '').replace(/\s+/g, ' ').slice(0, 400) })),
    }));
  return { violations: slim(raw.violations), incomplete: slim(raw.incomplete) };
}

/** Merge `value` under `key` into tests/browser/results/<file>.json, so a run leaves a record even where tests fail. */
export function record(file: string, key: string, value: unknown) {
  const path = resolve(RESULTS, `${file}.json`);
  let all: Record<string, unknown> = {};
  try {
    all = JSON.parse(readFileSync(path, 'utf8'));
  } catch {}
  all[key] = value;
  writeFileSync(path, JSON.stringify(all, null, 2));
}

/** Document wider than the window, and which elements stick out past the right edge. */
export async function overflow(page: Page): Promise<{ scrollWidth: number; clientWidth: number; sideways: boolean; offenders: string[]; inner: string[]; truncated: string[]; broken: string[]; tallestItem: number; tallestDay: number }> {
  return page.evaluate(() => {
    const de = document.documentElement;
    const vw = de.clientWidth;
    const offenders: string[] = [];
    const describe = (el: Element) => `${el.tagName.toLowerCase()}${el.className && typeof el.className === 'string' ? '.' + el.className.trim().split(/\s+/).join('.') : ''} "${(el.textContent ?? '').trim().slice(0, 40)}"`;
    for (const el of document.querySelectorAll('body *')) {
      const r = el.getBoundingClientRect();
      if (r.width === 0 || r.height === 0) continue;
      if (r.right > vw + 1 || r.left < -1) {
        // Only report the outermost offender of a chain, and skip ones clipped by a scrolling/hidden ancestor.
        let clipped = false;
        for (let p = el.parentElement; p && p !== document.body; p = p.parentElement) {
          const o = getComputedStyle(p).overflowX;
          if (o !== 'visible') {
            const pr = p.getBoundingClientRect();
            if (pr.right <= vw + 1 && pr.left >= -1) clipped = true;
            break;
          }
        }
        if (!clipped && offenders.length < 8) offenders.push(`${describe(el)} [${Math.round(r.left)}..${Math.round(r.right)} of ${vw}]`);
      }
    }
    // Boxes that scroll sideways on their own, or cut their content off, inside a page that itself fits.
    const inner: string[] = [];
    const truncated: string[] = [];
    for (const el of document.querySelectorAll('body *')) {
      const h = el as HTMLElement;
      if (h.clientWidth === 0 || h.scrollWidth <= h.clientWidth + 1) continue;
      const o = getComputedStyle(h).overflowX;
      if (o === 'visible' || h.tagName === 'INPUT' || h.tagName === 'IFRAME' || h.classList.contains('sr-only')) continue; // .sr-only is clipped on purpose
      if (h.classList.contains('pill-title')) {
        if (h.closest('a')) truncated.push(`${(h.textContent ?? '').trim()} (${h.clientWidth}px of ${h.scrollWidth}px)`);
      } else if (inner.length < 8) inner.push(`${describe(h)} overflow-x:${o} [content ${h.scrollWidth}px in ${h.clientWidth}px]`);
    }
    // Month items wrap their titles now. Which titles are broken inside a word, and how tall do items and days get?
    const broken: string[] = [];
    let tallestItem = 0;
    let tallestDay = 0;
    const probe = document.createElement('span');
    probe.style.cssText = 'position:absolute;visibility:hidden;white-space:nowrap;left:0;top:0';
    document.body.append(probe);
    for (const t of document.querySelectorAll<HTMLElement>('a.pill .pill-title, a.pill .pill-state')) {
      if (t.clientWidth === 0) continue; // the list is hidden (narrow layout with a detail open)
      const cs = getComputedStyle(t);
      probe.style.font = cs.font;
      const widest = Math.max(...(t.textContent ?? '').split(/\s+/).map((w) => ((probe.textContent = w), probe.getBoundingClientRect().width)));
      const lines = Math.round(t.getBoundingClientRect().height / parseFloat(cs.lineHeight));
      if (widest > t.clientWidth + 0.5) broken.push(`"${t.textContent}" (${Math.round(t.clientWidth)}px wide, longest word needs ${Math.round(widest)}px, ${lines} lines)`);
      tallestItem = Math.max(tallestItem, Math.round(t.closest('a')!.getBoundingClientRect().height));
    }
    probe.remove();
    for (const c of document.querySelectorAll('.day-cell')) tallestDay = Math.max(tallestDay, Math.round(c.getBoundingClientRect().height));
    return { scrollWidth: de.scrollWidth, clientWidth: vw, sideways: de.scrollWidth > vw, offenders, inner, truncated, broken, tallestItem, tallestDay };
  });
}

/** What has keyboard focus, in words. */
export async function focused(page: Page): Promise<{ tag: string; role: string | null; name: string; inIntro: boolean; pane: string | null; ring: boolean; outline: string }> {
  return page.evaluate(() => {
    const el = document.activeElement as HTMLElement | null;
    if (!el || el === document.body) return { tag: 'body', role: null, name: '', inIntro: false, pane: null, ring: false, outline: '' };
    const cs = getComputedStyle(el);
    const ring = (cs.outlineStyle !== 'none' && parseFloat(cs.outlineWidth) > 0) || cs.boxShadow !== 'none';
    const pane = el.closest('.rail') ? 'rail' : el.closest('.list-pane') ? 'list' : el.closest('.detail-pane') ? 'detail' : null;
    const name = el.getAttribute('aria-label') ?? (el as HTMLInputElement).labels?.[0]?.textContent ?? el.textContent ?? '';
    return { tag: el.tagName.toLowerCase(), role: el.getAttribute('role'), name: name.trim().replace(/\s+/g, ' ').slice(0, 80), inIntro: Boolean(el.closest('[data-intro]')), pane, ring, outline: `${cs.outlineWidth} ${cs.outlineStyle} ${cs.outlineColor}` };
  });
}

/** Press Tab until `match` is true of the focused element; returns how many presses, or -1 when the page ran out (focus came back round). */
export async function tabTo(page: Page, match: (f: Awaited<ReturnType<typeof focused>>) => boolean, max = 150): Promise<number> {
  for (let i = 1; i <= max; i++) {
    await page.keyboard.press('Tab');
    const f = await focused(page);
    if (match(f)) return i;
  }
  return -1;
}

// ---- Keyboard walking

export type Stop = {
  tag: string;
  role: string | null;
  /** aria-pressed, for the toggle buttons (Month/List, kind filters). */
  pressed: string | null;
  name: string;
  pane: string | null;
  inIntro: boolean;
  /** A focus indicator can be seen: an outline (not transparent, and not the one the element has anyway), or a box-shadow that it does not have unfocused. */
  indicator: boolean;
  outline: string;
  /** The outline is cut off by an ancestor with overflow hidden/auto. */
  clipped: string | null;
  /** The centre of the control is outside the window, or covered by something else. */
  obscured: string | null;
  size: string;
};

/** Remember what every focusable control looks like unfocused, so a focus indicator can be told from a state outline. */
export async function snapshotUnfocused(page: Page) {
  await page.evaluate(() => {
    const w = window as any;
    w.__kb = w.__kb ?? new WeakMap();
    (document.activeElement as HTMLElement | null)?.blur?.();
    for (const el of document.querySelectorAll('a[href], button, input, select, textarea, summary, iframe, [tabindex]')) {
      const cs = getComputedStyle(el);
      w.__kb.set(el, { outline: `${cs.outlineStyle} ${cs.outlineWidth} ${cs.outlineColor}`, shadow: cs.boxShadow, border: cs.borderColor, bg: cs.backgroundColor });
    }
  });
}

export async function stop(page: Page): Promise<Stop | null> {
  return page.evaluate(() => {
    const el = document.activeElement as HTMLElement | null;
    if (!el || el === document.body || el === document.documentElement) return null;
    const cs = getComputedStyle(el);
    const base = (window as any).__kb?.get(el) ?? { outline: 'none', shadow: 'none', border: '', bg: '' };
    const now = `${cs.outlineStyle} ${cs.outlineWidth} ${cs.outlineColor}`;
    const transparent = /rgba\(\d+, \d+, \d+, 0\)|transparent/.test(cs.outlineColor);
    const hasOutline = cs.outlineStyle !== 'none' && parseFloat(cs.outlineWidth) > 0 && !transparent && now !== base.outline;
    const hasShadow = cs.boxShadow !== 'none' && cs.boxShadow !== base.shadow;
    const hasOther = (base.border && cs.borderColor !== base.border) || (base.bg && cs.backgroundColor !== base.bg);
    const r = el.getBoundingClientRect();
    // Is the outline cut off?
    let clipped: string | null = null;
    if (hasOutline) {
      const grow = parseFloat(cs.outlineOffset) + parseFloat(cs.outlineWidth);
      for (let p = el.parentElement; p && p !== document.documentElement; p = p.parentElement) {
        const o = getComputedStyle(p);
        if (o.overflowX === 'visible' && o.overflowY === 'visible') continue;
        const pr = p.getBoundingClientRect();
        const cut = [r.left - grow < pr.left - 0.5 && 'left', r.right + grow > pr.right + 0.5 && 'right', r.top - grow < pr.top - 0.5 && 'top', r.bottom + grow > pr.bottom + 0.5 && 'bottom'].filter(Boolean);
        // A scrolling pane only cuts the ring when the control sits against its edge; report it the same way.
        if (cut.length) {
          clipped = `${cut.join('+')} by ${p.tagName.toLowerCase()}.${String(p.className).trim().split(/\s+/).join('.')}`;
          break;
        }
      }
    }
    let obscured: string | null = null;
    const cx = r.left + r.width / 2;
    const cy = r.top + r.height / 2;
    if (r.width === 0 || r.height === 0) obscured = 'has no size (hidden)';
    else if (r.bottom <= 0 || r.right <= 0 || r.left >= innerWidth || r.top >= innerHeight) obscured = `outside the window (${Math.round(cx)},${Math.round(cy)})`;
    else if (cx < 0 || cy < 0 || cx > innerWidth || cy > innerHeight) obscured = null; // a tall box (a PDF frame) partly in view: its centre is below the fold, which is fine
    else {
      const top = document.elementFromPoint(cx, cy);
      if (top && top !== el && !el.contains(top) && !top.contains(el)) obscured = `covered by ${top.tagName.toLowerCase()}.${String(top.className).trim().split(/\s+/).join('.')}`;
    }
    const pane = el.closest('.rail') ? 'rail' : el.closest('.list-pane') ? 'list' : el.closest('.detail-pane') ? 'detail' : null;
    const name = el.getAttribute('aria-label') ?? (el as HTMLInputElement).labels?.[0]?.textContent ?? el.getAttribute('title') ?? el.textContent ?? '';
    return {
      tag: el.tagName.toLowerCase() + ((el as HTMLInputElement).type && el.tagName === 'INPUT' ? `[${(el as HTMLInputElement).type}]` : ''),
      role: el.getAttribute('role'),
      pressed: el.getAttribute('aria-pressed'),
      name: name.trim().replace(/\s+/g, ' ').slice(0, 70),
      pane,
      inIntro: Boolean(el.closest('[data-intro]')),
      indicator: Boolean(hasOutline || hasShadow || hasOther),
      outline: now,
      clipped,
      obscured,
      size: `${Math.round(r.width)}x${Math.round(r.height)}`,
    };
  });
}

/** Tab through the whole page once from the top; every stop in order. Stops when focus leaves the page or comes back to the first control. */
export async function tabWalk(page: Page, max = 200): Promise<Stop[]> {
  await snapshotUnfocused(page);
  await page.evaluate(() => {
    (document.activeElement as HTMLElement | null)?.blur?.();
    getSelection()?.removeAllRanges();
    scrollTo(0, 0);
  });
  // Put the starting point at the top of the document.
  await page.evaluate(() => {
    document.body.tabIndex = -1;
    document.body.focus();
    document.body.removeAttribute('tabindex');
  });
  const stops: Stop[] = [];
  let blanks = 0;
  for (let i = 0; i < max; i++) {
    await page.keyboard.press('Tab');
    const s = await stop(page);
    if (!s) {
      // Either focus left the page (browser chrome) or it is inside a frame that reports nothing (Chrome's PDF viewer). Allow a few.
      if (++blanks > 20) break;
      continue;
    }
    blanks = 0;
    if (stops.length && s.name === stops[0].name && s.tag === stops[0].tag && s.pane === stops[0].pane) break;
    stops.push(s);
  }
  return stops;
}

/** Tab (or Shift+Tab) until the focused control matches; returns the number of presses, or -1. */
export async function tabUntil(page: Page, match: (s: Stop) => boolean, opts: { max?: number; back?: boolean } = {}): Promise<number> {
  for (let i = 1; i <= (opts.max ?? 80); i++) {
    await page.keyboard.press(opts.back ? 'Shift+Tab' : 'Tab');
    const s = await stop(page);
    if (s && match(s)) return i;
  }
  return -1;
}

/** Visible controls a mouse can use that the Tab key never reached. */
export async function unreachable(page: Page, reached: Stop[]): Promise<string[]> {
  const all = await page.evaluate(() =>
    [...document.querySelectorAll('a[href], button, input, select, textarea, [role=tab], [role=button], [onclick]')]
      .filter((el) => {
        const r = el.getBoundingClientRect();
        const cs = getComputedStyle(el);
        return r.width > 0 && r.height > 0 && cs.visibility !== 'hidden' && !(el as HTMLButtonElement).disabled;
      })
      .map((el) => (el.getAttribute('aria-label') ?? (el as HTMLInputElement).labels?.[0]?.textContent ?? el.getAttribute('title') ?? el.textContent ?? '').trim().replace(/\s+/g, ' ').slice(0, 70)),
  );
  const names = new Set(reached.map((s) => s.name));
  return all.filter((n) => !names.has(n));
}

// ---- The live region (what a screen reader is told without focus moving)

/** Start recording every change to the app's one polite live region (`.app > [role=status]`). False if there is none. */
export async function watchLive(page: Page): Promise<boolean> {
  return page.evaluate(() => {
    const w = window as any;
    w.__live = [];
    w.__liveObs?.disconnect();
    const el = document.querySelector('.app > [role=status][aria-live]');
    if (!el) return false;
    w.__liveObs = new MutationObserver(() => w.__live.push(el.textContent ?? ''));
    w.__liveObs.observe(el, { childList: true, characterData: true, subtree: true });
    return true;
  });
}
/** Everything put in the live region since watchLive (or the last call with `clear`), in order. A repeat shows as a second entry. */
export async function said(page: Page, clear = true): Promise<string[]> {
  return page.evaluate((c) => {
    const w = window as any;
    const out = ((w.__live ?? []) as string[]).map((t) => t.replace(/\u00a0/g, '').trim()).filter(Boolean);
    if (c) w.__live = [];
    return out;
  }, clear);
}
/** The accessible name Chrome computes for an element (its text alternative, as a screen reader gets it). */
export async function accName(page: Page, selector: string): Promise<string[]> {
  const client = await page.context().newCDPSession(page);
  const { root } = await client.send('DOM.getDocument', { depth: 0 });
  const { nodeIds } = await client.send('DOM.querySelectorAll', { nodeId: root.nodeId, selector });
  const names: string[] = [];
  for (const nodeId of nodeIds) {
    const { nodes } = await client.send('Accessibility.getPartialAXTree', { nodeId, fetchRelatives: false });
    names.push(String(nodes[0]?.name?.value ?? ''));
  }
  await client.detach();
  return names;
}
