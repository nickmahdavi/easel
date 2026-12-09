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
const WIDTHS = [360, 480, 680, 768, 960, 1024, 1180, 1280, 1920];
const SHOT_AT = new Set([360, 1280]);

async function measure(page: Page, name: string, width: number, shot: boolean): Promise<string[]> {
  const o = await overflow(page);
  record('layout', `${name}@${width}`, o);
  if ((shot && SHOT_AT.has(width)) || ([680, 1024, 1180].includes(width) && /^(dates-month|month-with-date-open|dates-month-next)$/.test(name))) await page.screenshot({ path: resolve(SHOTS, `${name}-${width}.png`), fullPage: true });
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

test('TC-INT-07 step 2 [stand-in] Month is offered only from 680 px; below that Dates is the list, with the state words', async () => {
  const a = await standardState(b.ctx);
  const problems: string[] = [];
  const seen: Record<string, unknown> = {};
  for (const width of [360, 480, 679, 680]) {
    const { page, context } = await open(b, a, { width, height: 800 });
    const seg = page.locator('.seg');
    const offered = (await seg.count()) > 0 && (await seg.isVisible());
    const grid = await page.locator('.grid').count();
    const rows = await page.locator('.event-row').count();
    const o = await overflow(page);
    seen[width] = { monthListOffered: offered, grid, rows, broken: o.broken, tallestItem: o.tallestItem };
    if (width < 680) {
      if (offered) problems.push(`${width}: Month/List is offered`);
      if (grid || !rows) problems.push(`${width}: Dates is not the list (grid ${grid}, rows ${rows})`);
      const words = await page.locator('.event-row .tag').allInnerTexts();
      for (const w of ['Missing', 'Late', 'Graded', 'Unconfirmed']) if (!words.includes(w)) problems.push(`${width}: the list has no "${w}"`);
    } else {
      if (!offered || !grid) problems.push(`${width}: Month is not offered or not shown (offered ${offered}, grid ${grid})`);
      if (o.broken.length) problems.push(`${width}: ${o.broken.join('; ')}`);
    }
    await context.close();
  }
  // Resizing across the line with the month showing.
  const { page, context } = await open(b, a, { width: 900, height: 800 });
  await page.locator('.grid').waitFor();
  await page.setViewportSize({ width: 500, height: 800 });
  await settle(page);
  seen['900 -> 500'] = { grid: await page.locator('.grid').count(), rows: await page.locator('.event-row').count(), sideways: (await overflow(page)).sideways };
  if (await page.locator('.grid').count()) problems.push('narrowing the window from 900 to 500 leaves the month showing');
  await page.setViewportSize({ width: 900, height: 800 });
  await settle(page);
  if (!(await page.locator('.grid').count())) problems.push('widening again does not bring the month back');
  await context.close();
  record('layout', 'where Month is offered', seen);
  assert.deepEqual(problems, []);
});

test('TC-INT-07 [stand-in] To review at 960 px or less: the two buttons sit under the title and the title keeps whole words', async () => {
  const a = await standardState(b.ctx);
  const problems: string[] = [];
  const seen: Record<string, unknown> = {};
  for (const width of [360, 480, 768, 960]) {
    const { page, context } = await open(b, a, { width, height: 800, hash: '#/review' });
    await page.locator('.event-row').first().waitFor();
    const m = await page.locator('.event-row').first().evaluate((li) => {
      const link = li.querySelector('a')!.getBoundingClientRect();
      const actions = li.querySelector('.row-actions')!.getBoundingClientRect();
      const t = li.querySelector('.row-title') as HTMLElement;
      const probe = document.createElement('span');
      probe.style.cssText = 'position:absolute;visibility:hidden;white-space:nowrap;font:' + getComputedStyle(t).font;
      document.body.append(probe);
      const widest = Math.max(...(t.textContent ?? '').split(/\s+/).map((w) => ((probe.textContent = w), probe.getBoundingClientRect().width)));
      probe.remove();
      return { linkWidth: Math.round(link.width), actionsBelow: actions.top >= link.bottom - 1, titleWidth: t.clientWidth, widestWord: Math.round(widest), row: Math.round(li.getBoundingClientRect().width) };
    });
    seen[width] = m;
    if (!m.actionsBelow) problems.push(`${width}: the buttons are beside the title, not under it (link ${m.linkWidth}px of a ${m.row}px row)`);
    if (m.widestWord > m.titleWidth) problems.push(`${width}: the title is broken inside a word (${m.titleWidth}px for a ${m.widestWord}px word)`);
    await context.close();
  }
  record('layout', 'To review rows', seen);
  assert.deepEqual(problems, []);
});
