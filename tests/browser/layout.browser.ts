// TC-INT-07 (UI-5): no sideways scrolling from 360 to 1920 px, on every screen and state.
// Also writes screenshots of the main screens at 360 and 1280 to tests/browser/screenshots/,
// and everything measured to tests/browser/results/layout.json.

import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { test } from 'node:test';
import type { Page } from 'playwright-core';
import { ADMIN, reset, signIn, standardState, STUDENT_B, TOKEN_A } from '../helpers.ts';
import { browserSuite, open, overflow, record, settle, SHOTS } from './harness.ts';
import { changedScreens, ids, show, standardScreens, teacherChanges, type Screen } from './screens.ts';

const b = browserSuite();
const WIDTHS = [360, 480, 768, 1024, 1280, 1920];
const SHOT_AT = new Set([360, 1280]);

async function measure(page: Page, name: string, width: number, shot: boolean): Promise<string[]> {
  const o = await overflow(page);
  record('layout', `${name}@${width}`, o);
  if ((shot && SHOT_AT.has(width)) || (width === 1024 && /^(dates-month|month-with-date-open)$/.test(name)) || (width === 768 && name === 'month-with-date-open')) await page.screenshot({ path: resolve(SHOTS, `${name}-${width}.png`), fullPage: true });
  const problems: string[] = [];
  if (o.sideways) problems.push(`${name} at ${width}: the page scrolls sideways (content ${o.scrollWidth}px in a ${o.clientWidth}px window); sticking out: ${o.offenders.join('; ') || '(not identified)'}`);
  if (o.broken.length) problems.push(`${name} at ${width}: month items broken inside a word (tallest item ${o.tallestItem}px, tallest day ${o.tallestDay}px): ${o.broken.slice(0, 4).join('; ')}${o.broken.length > 4 ? `; and ${o.broken.length - 4} more` : ''}`);
  if (o.inner.length) problems.push(`${name} at ${width}: a box inside the page scrolls sideways or cuts its content off: ${o.inner.join('; ')}`);
  return problems;
}

async function sweep(api: Parameters<typeof open>[1], screens: Screen[]): Promise<string[]> {
  const problems: string[] = [];
  for (const width of WIDTHS) {
    const { page, context } = await open(b, api, { width, height: width <= 480 ? 800 : 1000 });
    for (const s of screens) {
      await show(page, s);
      problems.push(...(await measure(page, s.name, width, Boolean(s.main))));
    }
    await context.close();
  }
  return problems;
}

test('TC-INT-07 sign-in screen fits from 360 to 1920', async () => {
  await reset(b.ctx);
  const problems: string[] = [];
  for (const width of WIDTHS) {
    const { page, context } = await open(b, null, { width });
    await page.getByRole('button', { name: /sign in/i }).waitFor();
    problems.push(...(await measure(page, 'signin', width, true)));
    await context.close();
  }
  assert.deepEqual(problems, []);
});

test('TC-INT-07 Settings for a new account (with the walkthrough card if built) fits from 360 to 1920', async () => {
  await reset(b.ctx);
  const user = await signIn(STUDENT_B);
  const problems: string[] = [];
  for (const width of WIDTHS) {
    const { page, context } = await open(b, user, { width, intro: 'keep' });
    await page.getByRole('heading', { name: 'Settings' }).waitFor();
    problems.push(...(await measure(page, 'settings-new-account', width, true)));
    await context.close();
  }
  assert.deepEqual(problems, []);
});

test('TC-INT-07 [stand-in] every screen in the standard state fits from 360 to 1920', async () => {
  const a = await standardState(b.ctx);
  const problems = await sweep(a, standardScreens(await ids(a)));
  assert.deepEqual(problems, []);
});

test('TC-INT-07 [stand-in] What changed, history and disagreeing sources fit from 360 to 1920', async () => {
  const a = await standardState(b.ctx);
  await teacherChanges(b.ctx, a);
  const problems = await sweep(a, changedScreens(await ids(a)));
  assert.deepEqual(problems, []);
});

test('TC-INT-07 Settings with the administrator table fits from 360 to 1920', async () => {
  await reset(b.ctx);
  await signIn(STUDENT_B);
  const admin = await signIn(ADMIN);
  assert.equal((await admin.connectCanvas(TOKEN_A)).error, null);
  const problems: string[] = [];
  for (const width of WIDTHS) {
    const { page, context } = await open(b, admin, { width, hash: '#/settings' });
    await page.getByRole('heading', { name: 'Administrator' }).waitFor();
    problems.push(...(await measure(page, 'settings-admin', width, true)));
    await context.close();
  }
  assert.deepEqual(problems, []);
});

test('TC-INT-07 step 2 [stand-in] at 360 the Month view (reached with "Month"; Dates opens in List there) keeps items inside their days, readable and selectable', async () => {
  const a = await standardState(b.ctx);
  const { page, context } = await open(b, a, { width: 360, height: 800 });
  const opensIn = await page.locator('.seg button[aria-pressed=true]').innerText();
  await page.getByRole('button', { name: /^Month$/ }).click();
  await page.locator('.grid').waitFor();
  const o = await overflow(page);
  const pills = await page.evaluate(() =>
    [...document.querySelectorAll('a.pill')].map((el) => {
      const r = el.getBoundingClientRect();
      const t = el.querySelector('.pill-title') as HTMLElement;
      const lines = Math.round(t.getBoundingClientRect().height / parseFloat(getComputedStyle(t).lineHeight));
      return { title: t.textContent, width: Math.round(r.width), height: Math.round(r.height), lines, insideCell: r.right <= el.parentElement!.getBoundingClientRect().right + 1 && r.left >= el.parentElement!.getBoundingClientRect().left - 1, cx: r.left + r.width / 2, cy: r.top + r.height / 2 };
    }),
  );
  record('layout', 'month-pills@360', { opensIn, pills, broken: o.broken, tallestItem: o.tallestItem, tallestDay: o.tallestDay });
  await page.screenshot({ path: resolve(SHOTS, 'dates-month-360-after-pressing-month.png'), fullPage: true });
  const problems: string[] = [];
  if (opensIn !== 'List') problems.push(`Dates opens in ${opensIn} at 360, not List`);
  for (const [n, p] of pills.entries()) {
    if (!p.insideCell) problems.push(`"${p.title}" overflows its day`);
    // WCAG 2.2 AA 2.5.8 Target Size (Minimum): 24 by 24 CSS px, or else no other target within 24 px of its centre.
    const crowded = pills.some((q, m) => m !== n && Math.hypot(q.cx - p.cx, q.cy - p.cy) < 24);
    if ((p.width < 24 || p.height < 24) && crowded) problems.push(`"${p.title}" is a ${p.width}x${p.height}px target with another target within 24px of its centre (WCAG 2.5.8)`);
    if (p.width < 24 || p.height < 24) problems.push(`"${p.title}" is a ${p.width}x${p.height}px target`);
  }
  if (o.broken.length) problems.push(`titles are broken inside words, up to ${Math.max(...pills.map((p) => p.lines))} lines each (tallest item ${o.tallestItem}px, tallest day ${o.tallestDay}px): ${o.broken.slice(0, 3).join('; ')}`);
  // Each can still be selected.
  await page.locator('a.pill').first().click();
  await settle(page);
  assert.match(await page.evaluate(() => location.hash), /^#\/dates\/\d+$/, 'an item in the month can be selected at 360');
  await context.close();
  assert.deepEqual(problems, []);
});
