// What the web client does when something goes wrong, and the ways back from a decision:
// Help before Canvas is connected (issue 45), a failed load (51), failed requests and a lost
// session (47), a failed save in the edit form (48), undoing "Not a real date" (46), and the
// open detail following a decision made on its row (53). Failures are made by answering the
// browser's own requests in its place; the server and the database are not touched by them.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Page } from 'playwright-core';
import { reset, signIn, standardState, STUDENT_B } from '../helpers.ts';
import { browserSuite, go, open, said, settle, watchLive } from './harness.ts';
import { ids } from './screens.ts';

const b = browserSuite();
const ctx = b.ctx;

const text = (page: Page, selector = 'body') => page.locator(selector).first().innerText();
/** Answer every POST that changes a date with this status, until the returned function is called. */
async function failEventSaves(page: Page, status: number) {
  const pattern = /\/api\/events\/\d+$/;
  const handler = (route: any) => (route.request().method() === 'POST' ? route.fulfill({ status, contentType: 'application/json', body: JSON.stringify({ error: status === 401 ? 'Sign in to continue' : 'The database is not answering' }) }) : route.continue());
  await page.route(pattern, handler);
  return () => page.unroute(pattern, handler);
}
const reviewRow = (page: Page, title: RegExp) => page.locator('main li.event-row').filter({ has: page.locator('.row-title', { hasText: title }) });

test('Issue 45: an account with no Canvas connected can open Help and come back to Settings', async () => {
  await reset(ctx);
  const user = await signIn(STUDENT_B);
  const { page, context } = await open(b, user, { intro: 'keep' });
  await page.getByRole('heading', { name: 'Settings', level: 1 }).waitFor();

  // The walkthrough's link.
  await page.locator('[data-intro]').getByRole('link', { name: 'More in Help' }).click();
  await settle(page);
  assert.equal(await text(page, 'main h1'), 'Help', '"More in Help" opens Help');
  assert.match(await text(page, 'main'), /Canvas access token/, 'Help says how to get a token');

  // Back, then the Help link in the side bar.
  const rail = page.getByRole('navigation', { name: 'Main' });
  await rail.getByRole('link', { name: 'Settings' }).click();
  await settle(page);
  assert.equal(await text(page, 'main h1'), 'Settings', 'the Settings link returns from Help');
  await rail.getByRole('link', { name: 'Help', exact: true }).click();
  await settle(page);
  assert.equal(await text(page, 'main h1'), 'Help', 'the Help link in the side bar opens Help');
  const current = await rail.locator('a[aria-current="page"]').allInnerTexts();
  assert.deepEqual(current.map((t) => t.trim()), ['Help'], 'only Help is marked as the current page');

  // No links that lead nowhere: the three screens that need Canvas are named in a note instead.
  for (const name of ['Dates', 'To review', 'What changed']) assert.equal(await rail.getByRole('link', { name, exact: true }).count(), 0, `no "${name}" link before Canvas is connected`);
  assert.match(await text(page, '.rail-note'), /appear here once Canvas is connected/);
  await context.close();
});

test('Issue 51: a failed load says so in plain words, offers "Try again", and recovers', async () => {
  const a = await standardState(ctx);
  const { page, context } = await open(b, a);
  await page.getByRole('heading', { name: 'Dates', level: 1 }).waitFor();

  // Easel answers with an error.
  const broken = (route: any) => route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: 'The database is not answering' }) });
  await page.route('**/api/courses', broken);
  await page.reload();
  await settle(page);
  assert.equal(await text(page, 'main .empty h2'), 'Something went wrong');
  assert.match(await text(page, 'main .empty'), /couldn’t load your courses and dates \(The database is not answering\)/);
  assert.doesNotMatch(await text(page), /npm run dev/, 'a problem at the server is not explained with a developer command');
  await page.unroute('**/api/courses', broken);
  await page.getByRole('button', { name: 'Try again' }).click();
  await page.getByRole('heading', { name: 'Dates', level: 1 }).waitFor();

  // Easel cannot be reached at all.
  const dead = (route: any) => route.abort();
  await page.route('**/api/**', dead);
  await page.reload();
  await settle(page);
  assert.equal(await text(page, 'main .empty h2'), 'Easel can’t be reached');
  assert.match(await text(page, 'main .empty'), /Check your connection, then try again\./);
  // The tests are served from localhost, where the note for someone running Easel themselves is shown.
  assert.match(await text(page, 'main .empty'), /Running Easel yourself\? Start the server with npm run dev\./);
  await page.unroute('**/api/**', dead);
  await page.getByRole('button', { name: 'Try again' }).click();
  await page.getByRole('heading', { name: 'Dates', level: 1 }).waitFor();
  await context.close();
});

test('Issue 47: a decision that cannot be saved is reported beside the list and not announced as done', async () => {
  const a = await standardState(ctx);
  const i = await ids(a);
  const { page, context } = await open(b, a, { hash: '#/review' });
  await watchLive(page);
  const row = reviewRow(page, /final project|presentation/i);
  await row.waitFor();

  const restore = await failEventSaves(page, 500);
  await row.getByRole('button', { name: /^Confirm/ }).click();
  await page.locator('.pane-notice').waitFor();
  assert.match(await text(page, '.pane-notice'), /couldn't save your decision about .*: The database is not answering\. Try again\./);
  assert.equal(await row.count(), 1, 'the date is still in To review');
  const heard = await said(page);
  assert.ok(!heard.some((m) => /^Confirmed/.test(m)), `nothing was announced as confirmed: ${JSON.stringify(heard)}`);
  assert.ok(heard.some((m) => /couldn't save your decision/.test(m)), `the failure was announced: ${JSON.stringify(heard)}`);
  assert.equal((await a.events()).find((e: any) => e.id === i.ev.final).user_status, null, 'nothing was saved');

  // Once Easel answers again the same button works and the notice goes.
  await restore();
  await row.getByRole('button', { name: /^Confirm/ }).click();
  await page.locator('.pane-notice').waitFor({ state: 'detached' });
  assert.equal((await a.events()).find((e: any) => e.id === i.ev.final).user_status, 'confirmed');
  await context.close();
});

test('Issue 47: when the session has gone, any action returns to sign-in and says why', async () => {
  const a = await standardState(ctx);
  const { page, context } = await open(b, a, { hash: '#/review' });
  const row = reviewRow(page, /final project|presentation/i);
  await row.waitFor();
  await failEventSaves(page, 401);
  await row.getByRole('button', { name: /^Not a real date/ }).click();
  await page.getByRole('alert').waitFor();
  assert.equal(await text(page, '[role="alert"]'), 'You were signed out. Sign in again to continue.');
  assert.equal(await page.getByRole('navigation', { name: 'Main' }).count(), 0, 'the app is replaced by the sign-in screen');
  await context.close();
});

test('Issue 47: starting a check that fails says so under the button, and the button can be used again', async () => {
  const a = await standardState(ctx);
  const { page, context } = await open(b, a);
  const failing = (route: any) => (route.request().method() === 'POST' ? route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ error: 'The database is not answering' }) }) : route.continue());
  await page.route('**/api/sync', failing);
  const button = page.getByRole('button', { name: 'Check Canvas now' });
  await button.click();
  await page.locator('.sync p', { hasText: /couldn't start the check/ }).waitFor();
  assert.equal(await text(page, '.sync p'), "Easel couldn't start the check: The database is not answering.");
  assert.ok(await button.isEnabled(), 'the button is ready to be pressed again');
  await context.close();
});

test('Issue 48: a save that fails keeps the edit form and what was typed, and saves on the second try', async () => {
  const a = await standardState(ctx);
  const i = await ids(a);
  const { page, context } = await open(b, a, { hash: `#/dates/${i.ev.hw5}` });
  const detail = page.locator('.detail-pane');
  await detail.getByRole('button', { name: 'Edit', exact: true }).click();
  await detail.getByLabel('Title').fill('Homework 5 (revised)');

  const restore = await failEventSaves(page, 500);
  await detail.getByRole('button', { name: 'Save changes' }).click();
  await detail.locator('.save-problem').waitFor();
  assert.equal(await text(page, '.detail-pane .save-problem'), "Easel couldn't save that: The database is not answering. Nothing was changed; try again.");
  assert.equal(await detail.locator('form.edit').count(), 1, 'the edit form is still open');
  assert.equal(await detail.getByLabel('Title').inputValue(), 'Homework 5 (revised)', 'what was typed is still there');
  assert.doesNotMatch(await text(page, '.detail-pane'), /Can't show this date/);

  await restore();
  await detail.getByRole('button', { name: 'Save changes' }).click();
  await detail.locator('form.edit').waitFor({ state: 'detached' });
  assert.equal(await text(page, '.detail-pane h1'), 'Homework 5 (revised)');
  assert.equal(await detail.locator('.save-problem').count(), 0, 'the message goes once the save works');
  await context.close();
});

test('Issue 46: "Not a real date" can be undone on the spot, and later from "Rejected dates"', async () => {
  const a = await standardState(ctx);
  const i = await ids(a);
  const { page, context } = await open(b, a, { hash: '#/review' });
  await watchLive(page);
  const row = reviewRow(page, /final project|presentation/i);
  await row.waitFor();
  const status = async () => (await a.events()).find((e: any) => e.id === i.ev.final).user_status;

  // Straight away: the row stays where it was, with Undo, and focus is on Undo.
  await row.getByRole('button', { name: /^Not a real date/ }).click();
  const undo = row.getByRole('button', { name: /^Undo removing/ });
  await undo.waitFor();
  assert.equal(await status(), 'rejected');
  assert.match(await row.innerText(), /Removed by you/);
  assert.equal(await row.getByRole('button', { name: /^Confirm/ }).count(), 0);
  assert.ok(await undo.evaluate((el) => el === document.activeElement), 'focus is on Undo');
  assert.ok((await said(page)).some((m) => /^Removed .*\. Undo is available\.$/.test(m)), `announced with the way back: ${JSON.stringify(await said(page))}`);
  await undo.click();
  await row.getByRole('button', { name: /^Confirm/ }).waitFor();
  assert.equal(await status(), null, 'Undo returns the date to undecided');

  // Later: after leaving and coming back it is under "Rejected dates", closed until opened.
  await row.getByRole('button', { name: /^Not a real date/ }).click();
  await undo.waitFor();
  await page.reload();
  await settle(page);
  const list = page.locator('details.rejected-dates');
  assert.equal((await list.locator('summary').innerText()).trim(), 'Rejected dates (1)');
  assert.equal(await list.evaluate((el) => (el as HTMLDetailsElement).open), false, 'closed by default');
  assert.equal(await reviewRow(page, /final project|presentation/i).filter({ visible: true }).count(), 0, 'not in the list to review');
  await list.locator('summary').click();
  await list.getByRole('button', { name: /^Restore/ }).click();
  await list.waitFor({ state: 'detached' });
  assert.equal(await status(), null, 'Restore returns the date to undecided');
  await reviewRow(page, /final project|presentation/i).getByRole('button', { name: /^Confirm/ }).waitFor();
  await context.close();
});

test('Issue 53: the open detail follows a decision made on its row', async () => {
  const a = await standardState(ctx);
  const i = await ids(a);
  const { page, context } = await open(b, a, { hash: `#/review/${i.ev.final}` });
  const detail = page.locator('.detail-pane');
  await detail.getByRole('button', { name: 'Confirm this date' }).waitFor();
  assert.match(await text(page, '.detail-pane .decide'), /Not on your calendar until you confirm it\./);

  await reviewRow(page, /final project|presentation/i).getByRole('button', { name: /^Confirm/ }).click();
  await detail.getByRole('button', { name: 'Undo my decision' }).waitFor();
  assert.equal(await detail.getByRole('button', { name: 'Confirm this date' }).count(), 0, 'the detail no longer offers to confirm');
  assert.match(await text(page, '.detail-pane .decide'), /On your calendar\./);
  await go(page, '#/review');
  await context.close();
});
