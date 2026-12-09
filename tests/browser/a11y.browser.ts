// TC-INT-08 step 1 (UI-3): axe-core, WCAG 2.0/2.1/2.2 A and AA rules, on every screen and state.
// Each screen is scanned at 1280 and at 360 wide (the narrow layout shows different controls).
// Everything found is written to tests/browser/results/axe.json; a test fails if its screen has violations.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Page } from 'playwright-core';
import { ADMIN, connectedState, reset, signIn, standardState, STUDENT_B, TOKEN_A } from '../helpers.ts';
import { axe, browserSuite, open, record, settle, type Violation } from './harness.ts';
import { changedScreens, ids, show, standardScreens, teacherChanges, type Screen } from './screens.ts';

const b = browserSuite();
const WIDTHS = [1280, 360];

const failures: string[] = [];
async function scan(page: Page, name: string) {
  const { violations, incomplete } = await axe(page);
  record('axe', name, { violations, incomplete: incomplete.map((v: Violation) => ({ id: v.id, nodes: v.nodes.length, first: v.nodes[0] })) });
  if (violations.length) failures.push(`${name}: ${violations.map((v) => `${v.id} (${v.impact}, ${v.nodes.length})`).join(', ')}`);
  return violations;
}
const report = (found: string[]) => assert.deepEqual(found, [], `axe violations:\n${found.join('\n')}`);

async function scanScreens(page: Page, screens: Screen[], width: number) {
  const before = failures.length;
  for (const s of screens) {
    await show(page, s);
    await scan(page, `${s.name}@${width}`);
  }
  return failures.slice(before);
}

test('TC-INT-08 axe: sign-in screen', async () => {
  await reset(b.ctx);
  const found: string[] = [];
  for (const width of WIDTHS) {
    const { page, context } = await open(b, null, { width });
    await page.getByRole('button', { name: /sign in/i }).waitFor();
    const before = failures.length;
    await scan(page, `signin@${width}`);
    // And with an error showing.
    await page.goto(`${page.url().split('#')[0]}#/signin/${encodeURIComponent('Only case.edu accounts can use Easel.')}`);
    await page.reload();
    await settle(page);
    await scan(page, `signin-error@${width}`);
    found.push(...failures.slice(before));
    await context.close();
  }
  report(found);
});

test('TC-INT-08 axe: Settings for a new account with no Canvas connected (walkthrough card left on if present)', async () => {
  await reset(b.ctx);
  const user = await signIn(STUDENT_B);
  const found: string[] = [];
  for (const width of WIDTHS) {
    const { page, context } = await open(b, user, { width, intro: 'keep' });
    await page.getByRole('heading', { name: 'Settings' }).waitFor();
    const before = failures.length;
    await scan(page, `settings-new-account@${width}`);
    found.push(...failures.slice(before));
    await context.close();
  }
  report(found);
});

test('TC-INT-08 axe: every screen in the standard state', async () => {
  const a = await standardState(b.ctx);
  const i = await ids(a);
  const found: string[] = [];
  for (const width of WIDTHS) {
    const { page, context } = await open(b, a, { width });
    found.push(...(await scanScreens(page, standardScreens(i), width)));
    await context.close();
  }
  report(found);
});

test('TC-INT-08 axe: first-use walkthrough cards (skipped if the walkthrough is not built)', async (t) => {
  const a = await connectedState(b.ctx);
  const i = await ids(a).catch(() => null);
  const { page, context } = await open(b, a, { intro: 'keep' });
  const found: string[] = [];
  let seen = 0;
  for (const [name, hash] of [['dates', '#/dates'], ['review', '#/review'], ['changes', '#/changes'], ['course', `#/course/${i?.course ?? (await a.course()).id}`], ['settings', '#/settings']] as const) {
    await show(page, { name, hash });
    if (!(await page.locator('[data-intro]').count())) continue;
    seen++;
    const before = failures.length;
    await scan(page, `intro-${name}@1280`);
    found.push(...failures.slice(before));
  }
  await context.close();
  if (!seen) return t.skip('no [data-intro] card on any screen');
  report(found);
});

test('TC-INT-08 axe: What changed, history, sources that disagree, after changes made through the mock', async () => {
  const a = await standardState(b.ctx);
  await teacherChanges(b.ctx, a);
  const i = await ids(a);
  const found: string[] = [];
  for (const width of WIDTHS) {
    const { page, context } = await open(b, a, { width });
    found.push(...(await scanScreens(page, changedScreens(i), width)));
    await context.close();
  }
  report(found);
});

test('TC-INT-08 axe: Settings with the administrator section', async () => {
  await reset(b.ctx);
  const a = await signIn(STUDENT_B);
  void a;
  const admin = await signIn(ADMIN);
  const s = await admin.connectCanvas(TOKEN_A);
  assert.equal(s.error, null);
  const found: string[] = [];
  for (const width of WIDTHS) {
    const { page, context } = await open(b, admin, { width, hash: '#/settings' });
    await page.getByRole('heading', { name: 'Administrator' }).waitFor();
    const before = failures.length;
    await scan(page, `settings-admin@${width}`);
    found.push(...failures.slice(before));
    await context.close();
  }
  report(found);
});
