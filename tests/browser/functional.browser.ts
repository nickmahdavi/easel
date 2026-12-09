// The browser-only steps of the functional cases (docs/FUNCTIONAL_TESTS.md section 8), in Google Chrome.
// The API-level halves of the same cases are in tests/*.test.ts. EV-5 to EV-10 come from the stand-in.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Locator, Page } from 'playwright-core';
import { BASE, connectedState, EV, one, standardState, type Browser as Api } from '../helpers.ts';
import { accName, browserSuite, go, open, record, said, settle, watchLive } from './harness.ts';
import { ids } from './screens.ts';

const b = browserSuite();
const ctx = b.ctx;

const RED = 'rgb(161, 29, 51)'; // --red, #a11d33 (was #b4233c before the contrast fix)
const BLUE = 'rgb(31, 79, 191)'; // --cobalt

const dayLabel = (ymd: string) => new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', weekday: 'long', month: 'long', day: 'numeric' }).format(new Date(`${ymd}T12:00:00Z`));
const monthLabel = (ymd: string) => new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', month: 'long', year: 'numeric' }).format(new Date(`${ymd}T12:00:00Z`));
const addMonths = (ymd: string, n: number) => {
  const [y, m] = ymd.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1 + n, 1, 12)).toISOString().slice(0, 10);
};
const monthsBetween = (a: string, c: string) => (Number(c.slice(0, 4)) - Number(a.slice(0, 4))) * 12 + Number(c.slice(5, 7)) - Number(a.slice(5, 7));

/** Show the month that holds `ymd`, using Earlier and Later from wherever the grid is. */
async function showMonth(page: Page, ymd: string) {
  for (let guard = 0; guard < 24; guard++) {
    const now = await page.locator('.month-nav h2').innerText();
    if (now === monthLabel(ymd)) return;
    const shown = new Date(`${now} 1 12:00 UTC`).toISOString().slice(0, 10);
    await page.getByRole('button', { name: monthsBetween(shown, ymd) > 0 ? 'Later' : 'Earlier', exact: true }).click();
  }
  throw new Error(`could not reach ${monthLabel(ymd)}`);
}
/** The month-grid cell for a day (the month must be showing). */
const cell = (page: Page, ymd: string) => page.locator('.day-cell:not(.outside)').filter({ has: page.locator('.day-num .sr-only', { hasText: new RegExp(`^${dayLabel(ymd)}(, today)?$`) }) });
/** The month-grid item with this title on this day. */
async function pill(page: Page, ymd: string, title: RegExp): Promise<Locator> {
  await showMonth(page, ymd);
  const hit = cell(page, ymd).locator('a.pill').filter({ has: page.locator('.pill-title', { hasText: title }) });
  assert.equal(await hit.count(), 1, `month view: expected one item matching ${title} on ${dayLabel(ymd)}; that cell holds: ${JSON.stringify(await cell(page, ymd).locator('a.pill').allInnerTexts())}`);
  return hit;
}
const style = (l: Locator, prop: string) => l.evaluate((el, p) => getComputedStyle(el).getPropertyValue(p), prop);
const struck = async (l: Locator) => (await style(l, 'text-decoration-line')).includes('line-through');
const bold = async (l: Locator) => Number(await style(l, 'font-weight')) >= 700;
const outline = async (l: Locator) => {
  const s = await l.evaluate((el) => {
    const c = getComputedStyle(el);
    return { style: c.outlineStyle, width: c.outlineWidth, color: c.outlineColor };
  });
  return s.style === 'none' || s.width === '0px' || /rgba\(0, 0, 0, 0\)|transparent/.test(s.color) ? 'none' : `${s.style} ${s.color}`;
};

async function listMode(page: Page) {
  await page.getByRole('button', { name: 'List', exact: true }).click();
  await page.locator('.event-row').first().waitFor();
}
async function monthMode(page: Page) {
  await page.getByRole('button', { name: 'Month', exact: true }).click();
  await page.locator('.grid').waitFor();
}
/** The list as data: [{ day heading, title, meta words, struck, bold }]. */
async function listRows(page: Page) {
  return page.evaluate(() =>
    [...document.querySelectorAll('.list-pane section')].flatMap((sec) => {
      const day = sec.querySelector('h2.day')?.textContent ?? '';
      return [...sec.querySelectorAll('li.event-row')].map((li) => {
        const t = li.querySelector('.row-title')!;
        const cs = getComputedStyle(t);
        return { day, title: t.textContent ?? '', meta: [...li.querySelectorAll('.row-meta > span')].map((s) => (s.textContent ?? '').trim()), struck: cs.textDecorationLine.includes('line-through'), bold: Number(cs.fontWeight) >= 700 };
      });
    }),
  );
}
const row = (rows: Awaited<ReturnType<typeof listRows>>, title: RegExp) => {
  const hit = rows.filter((r) => title.test(r.title));
  assert.equal(hit.length, 1, `list view: expected one row matching ${title}, found ${hit.length}: ${JSON.stringify(rows.map((r) => r.title))}`);
  return hit[0];
};
const reload = async (page: Page) => {
  await page.reload();
  await settle(page);
};

// ---------------------------------------------------------------------------------------------

test('TC-CAL-06 [stand-in] the month grid shows every dated item on its day; Earlier, Today, Later; List; legend', async () => {
  const a = await standardState(ctx);
  const { page, context } = await open(b, a, { height: 700 });
  const today = ctx.date(0);

  // Step 1
  assert.equal(await page.getByRole('heading', { level: 1 }).first().innerText(), 'Dates', 'step 1: Easel opens on Dates');
  assert.equal(await page.getByRole('button', { name: 'Month', exact: true }).getAttribute('aria-pressed'), 'true', 'step 1: Month view');
  assert.equal(await page.locator('.month-nav h2').innerText(), monthLabel(today), 'step 1: the current month');
  const marked = page.locator('.day-cell[aria-current=date]');
  assert.equal(await marked.count(), 1, 'step 1: one day is marked as today (aria-current="date")');
  assert.equal(await marked.locator('.day-num .sr-only').textContent(), `${dayLabel(today)}, today`, 'step 1: and it is today, in words');
  assert.equal(await marked.locator('.day-num').evaluate((el) => getComputedStyle(el).backgroundColor), 'rgb(23, 26, 31)', 'step 1: and drawn as a filled circle');

  // Step 2 (and the "any items that fall in it" of step 3): every item on its day, in the course colour.
  const chip = await page.locator('.course-list .chip').first().evaluate((el) => getComputedStyle(el).backgroundColor);
  const expected: [string, RegExp, number][] = [['EV-1', EV.hw1, 7], ['EV-2', EV.hw2, -3], ['EV-3', EV.hw3, -5], ['EV-4', EV.hw4, -2], ['EV-5', EV.hw5, 10], ['EV-6', EV.midterm, 14], ['EV-8', EV.quiz1, 9], ['EV-9', EV.proposal, 21], ['EV-10', EV.diagnostic, -4]];
  const problems: string[] = [];
  for (const [id, title, offset] of expected) {
    try {
      const p = await pill(page, ctx.date(offset), title);
      const bar = await style(p, 'border-left-color');
      if (bar !== chip) problems.push(`${id}: bar colour ${bar}, course chip ${chip}`);
    } catch (e) {
      problems.push(`${id}: ${(e as Error).message}`);
    }
  }
  assert.deepEqual(problems, [], 'step 2');
  // EV-7 is unconfirmed; the test document does not list it for the month view. Record what the UI does.
  await showMonth(page, ctx.date(30));
  record('functional', 'TC-CAL-06 EV-7 shown in month view while unconfirmed', (await cell(page, ctx.date(30)).locator('a.pill').allInnerTexts()).join(' | '));

  // Step 3
  await showMonth(page, today);
  await page.getByRole('button', { name: 'Later', exact: true }).click();
  assert.equal(await page.locator('.month-nav h2').innerText(), monthLabel(addMonths(today, 1)), 'step 3: Later shows the next month');
  await page.getByRole('button', { name: 'Earlier', exact: true }).click();
  assert.equal(await page.locator('.month-nav h2').innerText(), monthLabel(today), 'step 3: Earlier returns');
  for (let n = 0; n < 3; n++) await page.getByRole('button', { name: 'Earlier', exact: true }).click();
  assert.equal(await page.locator('.month-nav h2').innerText(), monthLabel(addMonths(today, -3)));
  await page.getByRole('button', { name: 'Today' }).click();
  assert.equal(await page.locator('.month-nav h2').innerText(), monthLabel(today), 'step 3: Today returns to the current month');

  // Step 4
  await listMode(page);
  const rows = await listRows(page);
  const order = rows.map((r) => r.day.replace(', today', ''));
  const want = [...new Set([-5, -4, -3, -2, 7, 9, 10, 14, 21, 30].map((n) => dayLabel(ctx.date(n))))];
  assert.deepEqual([...new Set(order)], want, 'step 4: day headings in date order');
  for (const r of rows) {
    assert.equal(r.meta[0], 'TEST 101', `step 4: ${r.title} shows the course code`);
    assert.match(r.meta[1], /^(Exam|Quiz|Assignment|Project|Presentation|Schedule change|Review session|Event)$/, `step 4: ${r.title} shows its type`);
    assert.match(r.meta[2], /^(All day|\d{1,2}:\d{2}\s?[AP]M)$/, `step 4: ${r.title} shows a time or "All day"`);
  }
  // "The list opens at today": the first day that is today or later is at the top of what is visible, past days above it.
  const pos = await page.evaluate(() => {
    const up = document.querySelector('.day.upcoming');
    const pane = document.querySelector('.list-pane')!;
    const first = document.querySelector('h2.day')!;
    return up ? { top: Math.round(up.getBoundingClientRect().top - pane.getBoundingClientRect().top), firstTop: Math.round(first.getBoundingClientRect().top - pane.getBoundingClientRect().top), text: up.textContent, scrollTop: pane.scrollTop, canScroll: pane.scrollHeight - pane.clientHeight } : null;
  });
  record('functional', 'TC-CAL-06 step 4 list position', pos);
  assert.ok(pos, 'step 4: a heading is marked as the first upcoming day');
  assert.equal(pos.text, dayLabel(ctx.date(7)), 'step 4: the first upcoming day is D+7');
  assert.ok(pos.top >= 0 && pos.top < 80 && pos.firstTop < 0, `step 4: the list opens at today (upcoming heading ${pos.top}px from the top of the pane, first heading ${pos.firstTop}px, pane scrolled ${pos.scrollTop}px of a possible ${pos.canScroll}px)`);

  // Step 5
  await page.locator('.event-row a').filter({ hasText: /Midterm/ }).click();
  const detail = page.locator('.detail-pane');
  await detail.getByRole('heading', { level: 1 }).waitFor();
  assert.match(await detail.getByRole('heading', { level: 1 }).innerText(), /Midterm/, 'step 5: title');
  assert.equal(await detail.locator('.when').innerText(), `${dayLabel(ctx.date(14))} at 10:00 AM`, 'step 5: date and time');
  assert.match(await detail.locator('.evidence').innerText(), /TEST 101 syllabus[\s\S]*Midterm Exam/, 'step 5: its source, quoted');

  // Step 6
  await go(page, '#/dates');
  await monthMode(page);
  assert.deepEqual(await page.locator('.legend li').allInnerTexts(), ['Done or past', 'Graded', 'Late or missing', 'Unconfirmed', 'Updated'], 'step 6: the legend');
  await context.close();
});

test('TC-CAL-07 [stand-in] done and past items are struck through, late and missing outlined in red, each with a word', async () => {
  const a = await standardState(ctx);
  const { page, context } = await open(b, a);
  const word = async (p: Locator) => ((await p.locator('.pill-state').count()) && (await p.locator('.pill-state').isVisible()) ? await p.locator('.pill-state').innerText() : null);
  const soft: string[] = [];
  const check = (ok: boolean, msg: string) => ok || soft.push(msg);

  const ev3 = await pill(page, ctx.date(-5), EV.hw3);
  check(await struck(ev3.locator('.pill-title')), 'step 1: EV-3 (submitted and graded) is not struck through in Month');
  const ev10 = await pill(page, ctx.date(-4), EV.diagnostic);
  check(await struck(ev10.locator('.pill-title')), 'step 2: EV-10 (past exam) is not struck through in Month');
  const ev2 = await pill(page, ctx.date(-3), EV.hw2);
  check((await outline(ev2)) === `solid ${RED}`, `step 3: EV-2 outline is ${await outline(ev2)}, expected solid red`);
  check((await word(ev2)) === 'Missing', `step 3: EV-2 shows the word ${JSON.stringify(await word(ev2))}, expected "Missing"`);
  const ev4 = await pill(page, ctx.date(-2), EV.hw4);
  check((await outline(ev4)) === `solid ${RED}`, `step 4: EV-4 outline is ${await outline(ev4)}, expected solid red`);
  check((await word(ev4)) === 'Late', `step 4: EV-4 shows the word ${JSON.stringify(await word(ev4))}, expected "Late"`);
  const ev1 = await pill(page, ctx.date(7), EV.hw1);
  check(!(await struck(ev1.locator('.pill-title'))) && (await outline(ev1)) === 'none', `step 5: EV-1 struck=${await struck(ev1.locator('.pill-title'))} outline=${await outline(ev1)}, expected neither`);
  // Not style alone: what a screen reader is given for each.
  const names = await accName(page, 'a.pill');
  record('functional', 'TC-CAL-07 accessible names in Month (as Chrome computes them)', names);
  check(names.some((n) => /^Homework 2\s*Missing\s*, TEST 101, 11:59 PM$/.test(n)), `step 3: no item is named "Homework 2 Missing, TEST 101, 11:59 PM": ${JSON.stringify(names)}`);
  check(names.some((n) => /^Homework 4\s*Late\s*, TEST 101, 11:59 PM$/.test(n)), 'step 4: no item is named "Homework 4 Late, TEST 101, 11:59 PM"');
  check(names.some((n) => /^Diagnostic exam\s*, TEST 101, all day$/.test(n)), 'an all-day item is not named "..., TEST 101, all day"');

  await listMode(page);
  let rows = await listRows(page);
  check(row(rows, EV.hw2).meta.includes('Missing'), 'step 6: EV-2 has no "Missing" in List');
  check(row(rows, EV.hw4).meta.includes('Late'), 'step 6: EV-4 has no "Late" in List');
  check(row(rows, EV.hw3).struck, 'step 6: EV-3 is not struck through in List');
  check(row(rows, EV.diagnostic).struck, 'step 6: EV-10 is not struck through in List');
  check(!row(rows, EV.hw1).struck, 'step 6: EV-1 is struck through in List before it is submitted');

  // Step 7
  ctx.mock.control({ op: 'update', kind: 'assignment', id: 2001, fields: { submission: { workflow_state: 'submitted', submitted_at: new Date().toISOString(), graded_at: null, score: null, grade: null, late: false, missing: false, excused: false } } });
  assert.equal((await a.check()).error, null);
  await reload(page);
  const ev1after = await pill(page, ctx.date(7), EV.hw1);
  check(await struck(ev1after.locator('.pill-title')), 'step 7: EV-1 is not struck through in Month after submitting');
  record('functional', 'TC-CAL-07 step 7 word on the submitted item in Month', await word(ev1after));
  check((await word(ev1after)) === 'Submitted', `step 7: the submitted item shows ${JSON.stringify(await word(ev1after))} in Month, expected the word "Submitted"`);
  await listMode(page);
  rows = await listRows(page);
  check(row(rows, EV.hw1).struck, 'step 7: EV-1 is not struck through in List after submitting');
  check(row(rows, EV.hw1).meta.includes('Submitted'), `step 7: EV-1 has no "Submitted" in List: ${row(rows, EV.hw1).meta.join(', ')}`);
  await context.close();
  assert.deepEqual(soft, []);
});

test('TC-CAL-07 at 360 px wide the state words are still shown in Month (not style alone)', async () => {
  const a = await standardState(ctx);
  const { page, context } = await open(b, a, { width: 360, height: 800 });
  await monthMode(page); // Dates opens in List at this width
  const ev2 = await pill(page, ctx.date(-3), EV.hw2);
  const ev4 = await pill(page, ctx.date(-2), EV.hw4);
  const visible = { missing: await ev2.locator('.pill-state').isVisible(), late: await ev4.locator('.pill-state').isVisible(), titleWidthPx: Math.round((await ev2.locator('.pill-title').boundingBox())?.width ?? 0), titleShown: await ev2.locator('.pill-title').evaluate((el) => el.scrollWidth <= el.clientWidth), missingWordFits: await ev2.locator('.pill-state').evaluate((el) => el.scrollWidth <= el.clientWidth && el.getBoundingClientRect().right <= el.closest('.day-cell')!.getBoundingClientRect().right) };
  record('functional', 'TC-CAL-07 at 360', visible);
  await page.locator('.grid').screenshot({ path: (await import('node:path')).resolve((await import('./harness.ts')).SHOTS, 'month-grid-360.png') });
  await context.close();
  assert.ok(visible.missing && visible.late && visible.missingWordFits, `at 360 px the words "Missing" and "Late" must be shown whole inside their day: ${JSON.stringify(visible)}`);
});

test('TC-CAL-08 [stand-in] graded items are outlined in blue and carry "Graded"; the score is not shown', async () => {
  const a = await standardState(ctx);
  const { page, context } = await open(b, a);
  const soft: string[] = [];
  const ev3 = await pill(page, ctx.date(-5), EV.hw3);
  if ((await outline(ev3)) !== `solid ${BLUE}`) soft.push(`step 1: EV-3 outline is ${await outline(ev3)}, expected solid blue`);
  if (!(await ev3.locator('.pill-state').isVisible()) || (await ev3.locator('.pill-state').innerText()) !== 'Graded') soft.push('step 1: EV-3 does not show the word "Graded" in Month');
  await listMode(page);
  if (!row(await listRows(page), EV.hw3).meta.includes('Graded')) soft.push('step 2: EV-3 has no "Graded" in List');

  // Step 3: the teacher grades Homework 4 (which was submitted late).
  ctx.mock.control({ op: 'update', kind: 'assignment', id: 2004, fields: { submission: { workflow_state: 'graded', submitted_at: ctx.at(-1, '08:00'), graded_at: new Date().toISOString(), score: 7, grade: '7', late: true, missing: false, excused: false } } });
  assert.equal((await a.check()).error, null);
  await reload(page);
  const ev4 = await pill(page, ctx.date(-2), EV.hw4);
  const ev4word = (await ev4.locator('.pill-state').count()) ? await ev4.locator('.pill-state').innerText() : null;
  if ((await outline(ev4)) !== `solid ${BLUE}`) soft.push(`step 3: after grading, EV-4 outline in Month is ${await outline(ev4)}, expected solid blue`);
  if (ev4word !== 'Graded') soft.push(`step 3: after grading, EV-4 carries ${JSON.stringify(ev4word)} in Month, expected "Graded"`);
  await listMode(page);
  const r4 = row(await listRows(page), EV.hw4);
  if (!r4.meta.includes('Graded')) soft.push(`step 3: after grading, EV-4 in List reads ${JSON.stringify(r4.meta)}, expected to include "Graded"`);

  // Step 4
  await page.locator('.event-row a').filter({ hasText: /^Homework 4/ }).click();
  const detail = page.locator('.detail-pane');
  await detail.getByRole('heading', { level: 1 }).waitFor();
  const text = await detail.innerText();
  if (/\b7 of 10\b|Score|\b7\s*\/\s*10\b/.test(text)) soft.push(`step 4: the date's detail pane shows the score: ${text}`);
  await context.close();
  assert.deepEqual(soft, []);
});

test('TC-CAL-09 an item whose date moved is bold with "Date changed" until opened, then not; then "Updated"', async () => {
  const a = await connectedState(ctx);
  const { page, context } = await open(b, a);
  const soft: string[] = [];
  const check = (ok: boolean, msg: string) => ok || soft.push(msg);

  ctx.mock.control({ op: 'update', kind: 'assignment', id: 2001, fields: { due_at: ctx.at(8, '23:59') } });
  assert.equal((await a.check()).error, null, 'step 1');
  await reload(page);
  let hw1 = await pill(page, ctx.date(8), EV.hw1);
  check(await bold(hw1.locator('.pill-title')), 'step 2: Homework 1 is not bold in Month');
  check(/, date changed$/.test((await hw1.textContent()) ?? ''), `step 2: the item's text for a screen reader is ${await hw1.textContent()}`);
  record('functional', 'TC-CAL-09 visible text of the moved item in Month', await hw1.innerText());
  await listMode(page);
  let r = row(await listRows(page), EV.hw1);
  check(r.bold, 'step 3: Homework 1 is not bold in List');
  check(r.meta.includes('Date changed'), `step 3: no "Date changed" tag: ${r.meta.join(', ')}`);

  // Step 4
  await page.locator('.event-row a').filter({ hasText: /^Homework 1/ }).click();
  const detail = page.locator('.detail-pane');
  await detail.getByRole('heading', { level: 1 }).waitFor();
  check((await detail.locator('.notice').allInnerTexts()).includes('This date changed since you last looked.'), `step 4: notices shown: ${JSON.stringify(await detail.locator('.notice').allInnerTexts())}`);

  // Step 5. "Back to dates" exists only in the narrow layout; note whether it can be used here.
  const back = detail.getByRole('link', { name: 'Back to dates' });
  record('functional', 'TC-CAL-09 step 5 "Back to dates" at 1280', { present: await back.count(), onScreen: await back.evaluate((el) => el.getBoundingClientRect().left >= 0).catch(() => false) });
  await page.waitForTimeout(300);
  r = row(await listRows(page), EV.hw1);
  check(!r.bold && !r.meta.includes('Date changed'), `step 5: in List after opening: bold=${r.bold}, ${r.meta.join(', ')}`);
  await go(page, '#/dates');
  await monthMode(page);
  hw1 = await pill(page, ctx.date(8), EV.hw1);
  check(!(await bold(hw1.locator('.pill-title'))), 'step 5: still bold in Month after opening');
  await reload(page);
  hw1 = await pill(page, ctx.date(8), EV.hw1);
  check(!(await bold(hw1.locator('.pill-title'))), 'step 5: bold again after a reload');

  // Step 6
  const desc = (await a.source('Homework 1', 'assignment')).revisions[0].content.description;
  ctx.mock.control({ op: 'update', kind: 'assignment', id: 2001, fields: { description: `${desc}<p>Show your work.</p>` } });
  assert.equal((await a.check()).error, null);
  await reload(page);
  await listMode(page);
  r = row(await listRows(page), EV.hw1);
  check(r.bold, 'step 6: not bold in List after the description was edited');
  check(r.meta.includes('Updated') && !r.meta.includes('Date changed'), `step 6: tags: ${r.meta.join(', ')}`);
  // Step 7
  await page.locator('.event-row a').filter({ hasText: /^Homework 1/ }).click();
  await detail.getByRole('heading', { level: 1 }).waitFor();
  check((await detail.locator('.notice').allInnerTexts()).includes('A source for this date was edited since you last looked. The date itself has not changed.'), `step 7: notices shown: ${JSON.stringify(await detail.locator('.notice').allInnerTexts())}`);
  // Step 8
  await page.waitForTimeout(300);
  r = row(await listRows(page), EV.hw1);
  check(!r.bold && !r.meta.includes('Updated'), `step 8: after opening: bold=${r.bold}, ${r.meta.join(', ')}`);
  // Step 9: with the mouse on the real button.
  await page.getByRole('button', { name: 'Check Canvas now' }).click();
  await a.waitSync();
  await page.waitForTimeout(2600); // the page polls every 2 s while a check runs
  await settle(page);
  r = row(await listRows(page), EV.hw1);
  check(!r.bold && !r.meta.includes('Updated') && !r.meta.includes('Date changed'), `step 9: after an unchanged check: bold=${r.bold}, ${r.meta.join(', ')}`);
  await context.close();
  assert.deepEqual(soft, []);
});

test('TC-CAL-09 at 360 px "Back to dates" returns to the list', async () => {
  const a = await standardState(ctx);
  const i = await ids(a);
  const { page, context } = await open(b, a, { width: 360, height: 800, hash: `#/dates/${i.ev.hw1}` });
  const back = page.getByRole('link', { name: 'Back to dates' });
  assert.ok(await back.isVisible(), '"Back to dates" is shown in the narrow layout');
  await back.click();
  await page.locator('.event-row').first().waitFor(); // at 360 Dates is in List
  assert.equal(await page.evaluate(() => location.hash), '#/dates');
  await context.close();
});

test('TC-CAL-10 [stand-in] times follow the browser time zone', async () => {
  const a = await standardState(ctx);
  const feedBefore = (await a.feed()).raw.replace(/DTSTAMP:.*\r\n/g, '');
  const read = async (timezoneId: string) => {
    const { page, context } = await open(b, a, { timezoneId });
    await listMode(page);
    const rows = await listRows(page);
    await context.close();
    const pick = (re: RegExp) => {
      const r = row(rows, re);
      return `${r.day.replace(', today', '')} | ${r.meta[2]}`;
    };
    return { ev6: pick(EV.midterm), ev1: pick(EV.hw1), ev5: pick(EV.hw5) };
  };
  const soft: string[] = [];
  const eq = (actual: string, expected: string, msg: string) => actual === expected || soft.push(`${msg}: expected "${expected}", shown "${actual}"`);

  const ny = await read('America/New_York');
  eq(ny.ev6, `${dayLabel(ctx.date(14))} | 10:00 AM`, 'step 1 EV-6');
  eq(ny.ev1, `${dayLabel(ctx.date(7))} | 11:59 PM`, 'step 1 EV-1');
  const la = await read('America/Los_Angeles');
  eq(la.ev6, `${dayLabel(ctx.date(14))} | 7:00 AM`, 'step 2 EV-6');
  eq(la.ev1, `${dayLabel(ctx.date(7))} | 8:59 PM`, 'step 2 EV-1');
  const tokyo = await read('Asia/Tokyo');
  // Independent arithmetic: the UTC instants, formatted for Tokyo.
  const inTokyo = (n: number, time: string) => {
    const t = new Date(ctx.at(n, time));
    const day = new Intl.DateTimeFormat('en-US', { timeZone: 'Asia/Tokyo', weekday: 'long', month: 'long', day: 'numeric' }).format(t);
    const clock = new Intl.DateTimeFormat('en-US', { timeZone: 'Asia/Tokyo', hour: 'numeric', minute: '2-digit' }).format(t);
    return `${day} | ${clock}`;
  };
  eq(tokyo.ev1, inTokyo(7, '23:59'), 'step 3 EV-1');
  assert.match(tokyo.ev1, new RegExp(`^${dayLabel(ctx.date(8))} \\| (12|1):\\d\\d PM$`), 'step 3: EV-1 is under D+8, early afternoon');
  eq(tokyo.ev6, inTokyo(14, '10:00'), 'step 3 EV-6');
  for (const [zone, got] of [['New York', ny], ['Los Angeles', la], ['Tokyo', tokyo]] as const) eq(got.ev5, `${dayLabel(ctx.date(10))} | All day`, `step 4 EV-5 in ${zone}`);
  record('functional', 'TC-CAL-10 shown', { ny, la, tokyo });
  assert.equal((await a.feed()).raw.replace(/DTSTAMP:.*\r\n/g, ''), feedBefore, 'step 5: the feed is unchanged by the browser zone');

  // Not in the test document: the date's detail pane and the edit form in another zone.
  const i = await ids(a);
  const { page, context } = await open(b, a, { timezoneId: 'America/Los_Angeles', hash: `#/dates/${i.ev.midterm}` });
  const when = await page.locator('.detail-pane .when').innerText();
  const says = await page.locator('.detail-pane .evidence-says').first().innerText();
  await page.getByRole('button', { name: 'Edit', exact: true }).click();
  const form = { label: await page.locator('form.edit label').nth(2).innerText(), time: await page.locator('form.edit input[type=time]').inputValue() };
  record('functional', 'TC-CAL-10 detail pane in Los Angeles', { when, says, form });
  await context.close();
  eq(when, `${dayLabel(ctx.date(14))} at 7:00 AM`, 'detail pane heading in Los Angeles');
  eq(says.split('\n')[0], `Says ${dayLabel(ctx.date(14))} at 10:00 AM (America/New_York time)`, 'evidence line in Los Angeles names the course zone');
  // In the course's own zone no zone is named.
  const nyPage = await open(b, a, { hash: `#/dates/${i.ev.midterm}` });
  eq((await nyPage.page.locator('.detail-pane .evidence-says').first().innerText()).split('\n')[0], `Says ${dayLabel(ctx.date(14))} at 10:00 AM`, 'evidence line in New York');
  await nyPage.context.close();
  // In Tokyo the day changes as well as the hour: the heading of the detail pane must agree with the list.
  const tk = await open(b, a, { timezoneId: 'Asia/Tokyo', hash: `#/dates/${i.ev.hw1}` });
  const whenTokyo = await tk.page.locator('.detail-pane .when').innerText();
  await tk.context.close();
  record('functional', 'TC-CAL-10 detail pane heading for EV-1 in Tokyo', { heading: whenTokyo, list: tokyo.ev1 });
  eq(whenTokyo, `${dayLabel(ctx.date(8))} at 1:59 PM`, 'detail pane heading for EV-1 in Tokyo (the list says ' + tokyo.ev1 + ')');
  assert.deepEqual(soft, []);
});

test('TC-CAL-10 the month grid puts a late-evening Eastern deadline on the next day in Tokyo', async () => {
  const a = await connectedState(ctx);
  const { page, context } = await open(b, a, { timezoneId: 'Asia/Tokyo' });
  await pill(page, ctx.date(8), EV.hw1); // asserts it is in D+8's cell
  await context.close();
});

test('TC-CAL-01 steps 1-4 the calendar link: shown, copied, the three "Add to" links', async () => {
  const a = await standardState(ctx);
  const link = await a.feedUrl();
  const { page, context } = await open(b, a, { clipboard: true });
  const box = page.locator('section.feed');
  await box.waitFor();
  assert.equal(await box.getByRole('heading').innerText(), 'Subscribe in your calendar app', 'step 1');
  const field = box.getByRole('textbox', { name: 'Calendar link' });
  assert.equal(await field.inputValue(), link, 'step 1: the field shows the link');
  assert.match(link, new RegExp(`^${BASE}/feed/[A-Za-z0-9_-]{20,}\\.ics$`), 'step 1: form of the link (port 4327 in this harness)');
  assert.equal(await field.getAttribute('readonly'), '', 'step 1: read-only');
  assert.match(await box.locator('p').innerText(), /Google Calendar and Outlook on the web need Easel hosted online/, 'step 1: explains web calendars');

  // Steps 2 and 3
  const copy = box.getByRole('button', { name: 'Copy link' });
  await watchLive(page);
  await copy.click();
  await box.getByRole('button', { name: 'Copied' }).waitFor({ timeout: 1000 });
  const t0 = Date.now();
  assert.equal(await page.evaluate(() => navigator.clipboard.readText()), link, 'step 3: the clipboard holds the link');
  await box.getByRole('button', { name: 'Copy link' }).waitFor({ timeout: 4000 });
  const shownFor = Date.now() - t0;
  assert.ok(shownFor > 1200 && shownFor < 3000, `step 2: "Copied" stayed for about ${shownFor} ms`);
  assert.deepEqual(await said(page), ['Calendar link copied.'], 'step 2: "Copied" is announced once');

  // Step 4 and the links of steps 6 and 7 (where they point; the calendar applications themselves are not driven).
  const webcal = link.replace(/^https?:/, 'webcal:');
  assert.equal(await box.getByRole('link', { name: 'Add to Apple Calendar' }).getAttribute('href'), webcal, 'step 4');
  const google = box.getByRole('link', { name: 'Add to Google Calendar' });
  assert.equal(await google.getAttribute('href'), `https://calendar.google.com/calendar/r?cid=${encodeURIComponent(webcal)}`, 'step 6');
  assert.equal(await google.getAttribute('target'), '_blank', 'step 6: new tab');
  const outlook = box.getByRole('link', { name: 'Add to Outlook' });
  assert.equal(await outlook.getAttribute('href'), `https://outlook.live.com/calendar/0/addfromweb?url=${encodeURIComponent(link)}&name=Easel`, 'step 7');
  assert.equal(await outlook.getAttribute('target'), '_blank', 'step 7: new tab');
  await context.close();
});

test('TC-CAL-02 in the browser: "Replace link" asks first; Cancel keeps the link, OK replaces it', async () => {
  const a = await connectedState(ctx);
  const old = await a.feedUrl();
  const { page, context } = await open(b, a);
  const box = page.locator('section.feed');
  const field = box.getByRole('textbox', { name: 'Calendar link' });
  await field.waitFor();
  const messages: string[] = [];
  let answer = false;
  page.on('dialog', (d) => {
    messages.push(`${d.type()}: ${d.message()}`);
    void (answer ? d.accept() : d.dismiss());
  });
  await box.getByRole('button', { name: 'Replace link' }).click();
  await page.waitForTimeout(300);
  assert.deepEqual(messages, ['confirm: Replace the calendar link? The old link stops working, and calendar apps using it will need the new one.']);
  assert.equal(await field.inputValue(), old, 'Cancel leaves the link as it was');
  assert.equal((await fetch(old)).status, 200);
  answer = true;
  await watchLive(page);
  await box.getByRole('button', { name: 'Replace link' }).click();
  await page.waitForFunction((o) => (document.querySelector('section.feed input') as HTMLInputElement).value !== o, old);
  const now = await field.inputValue();
  assert.notEqual(now, old, 'OK shows a new link');
  assert.deepEqual(await said(page), ['Calendar link replaced. The old link no longer works.'], 'the replacement is announced once');
  assert.equal((await fetch(old)).status, 404, 'the old link stops working');
  assert.equal((await fetch(now)).status, 200, 'the new link works');
  assert.equal(await box.getByRole('link', { name: 'Add to Apple Calendar' }).getAttribute('href'), now.replace(/^https?:/, 'webcal:'), 'the "Add to" links follow the new link');
  await context.close();
});

test('TC-EXT-08 [stand-in] steps 1-4 and 7: the edit form refuses an empty title or date, then saves', async () => {
  const a = await standardState(ctx);
  const i = await ids(a);
  const { page, context } = await open(b, a, { hash: `#/dates/${i.ev.hw5}` });
  const detail = page.locator('.detail-pane');
  const posts: string[] = [];
  page.on('request', (r) => r.method() === 'POST' && /\/api\/events\//.test(r.url()) && posts.push(r.postData() ?? ''));
  const soft: string[] = [];

  // Step 1
  await detail.getByRole('button', { name: 'Edit', exact: true }).click();
  const title = detail.getByLabel('Title');
  const date = detail.getByLabel('Date', { exact: true });
  const time = detail.getByLabel(/^Time/);
  assert.equal(await title.inputValue(), one(await a.events(), EV.hw5).title, 'step 1: Title filled');
  assert.equal(await date.inputValue(), ctx.date(10), 'step 1: Date filled');
  assert.equal(await time.inputValue(), '', 'step 1: Time empty for an all-day item');
  record('functional', 'TC-EXT-08 time field label', await detail.locator('form.edit label').nth(2).innerText());

  // Step 2
  const save = detail.getByRole('button', { name: 'Save changes' });
  await title.fill('');
  await save.click();
  await page.waitForTimeout(200);
  assert.deepEqual(posts.filter((p) => !/viewed/.test(p)), [], 'step 2: nothing is sent with an empty title');
  assert.ok(await detail.locator('form.edit').isVisible(), 'step 2: the form stays open');
  assert.equal(await title.evaluate((el: HTMLInputElement) => el.validity.valueMissing), true, 'step 2: the browser marks the title as missing');
  assert.equal(await page.evaluate(() => document.activeElement?.closest('label')?.textContent?.trim()), 'Title', 'step 2: focus is put on the title');
  // Same for an empty date.
  await title.fill('Homework 5');
  await date.fill('');
  await save.click();
  await page.waitForTimeout(200);
  assert.deepEqual(posts.filter((p) => !/viewed/.test(p)), [], 'step 2 (date): nothing is sent with an empty date');
  assert.equal(await date.evaluate((el: HTMLInputElement) => el.validity.valueMissing), true, 'step 2 (date): the browser marks the date as missing');
  // A title of spaces only must be refused as well (pattern on the field).
  await date.fill(ctx.date(10));
  await title.fill('   ');
  await save.click();
  await page.waitForTimeout(400);
  const afterSpaces = { sent: posts.filter((p) => !/viewed/.test(p)), formOpen: await detail.locator('form.edit').count(), heading: await detail.getByRole('heading', { level: 1 }).innerText() };
  record('functional', 'TC-EXT-08 title of spaces only', { ...afterSpaces, patternMismatch: afterSpaces.formOpen ? await title.evaluate((el: HTMLInputElement) => el.validity.patternMismatch) : null, message: afterSpaces.formOpen ? await title.evaluate((el: HTMLInputElement) => el.validationMessage) : null });
  if (afterSpaces.sent.length) soft.push(`a title of spaces only is accepted: the form closed and sent ${afterSpaces.sent.join(' ')}; heading now "${afterSpaces.heading}"`);
  if (!(await detail.locator('form.edit').count())) await detail.getByRole('button', { name: 'Edit', exact: true }).click();

  // Step 3
  await title.fill('Homework 5 (written part)');
  await date.fill(ctx.date(11));
  await time.fill('17:00');
  await save.click();
  await detail.locator('form.edit').waitFor({ state: 'detached' });
  assert.equal(await detail.getByRole('heading', { level: 1 }).innerText(), 'Homework 5 (written part)', 'step 3: heading');
  assert.equal(await detail.locator('.when').innerText(), `${dayLabel(ctx.date(11))} at 5:00 PM`, 'step 3: date and time');
  assert.match(await detail.locator('.decide').innerText(), /You edited this date\./, 'step 3');

  // Step 4
  await go(page, '#/dates');
  await listMode(page);
  const r = row(await listRows(page), /^Homework 5 \(written part\)$/);
  assert.equal(r.day.replace(', today', ''), dayLabel(ctx.date(11)), 'step 4: listed under D+11');
  assert.equal(r.meta[2], '5:00 PM', 'step 4');

  // Step 7
  await go(page, `#/dates/${i.ev.hw5}`);
  await detail.getByRole('button', { name: 'Edit', exact: true }).click();
  await detail.getByRole('button', { name: 'Use what the sources say' }).click();
  await detail.locator('form.edit').waitFor({ state: 'detached' });
  assert.equal(await detail.getByRole('heading', { level: 1 }).innerText(), 'Homework 5', 'step 7: title');
  assert.equal(await detail.locator('.when').innerText(), `${dayLabel(ctx.date(10))}, all day`, 'step 7: date');
  await context.close();
  assert.deepEqual(soft, []);
});

test('Course screen: the search box filters by title across kinds', async () => {
  const a = await standardState(ctx);
  const i = await ids(a);
  const { page, context } = await open(b, a, { hash: `#/course/${i.course}` });
  const search = page.getByRole('searchbox', { name: 'Search TEST 101 by title' });
  const titles = () => page.locator('.list-pane ul.rows .row-title').allInnerTexts();
  assert.deepEqual(await titles(), ['Homework 3', 'Homework 2', 'Homework 4', 'Homework 1', 'Homework 5'], 'opens on Assignments');
  await watchLive(page);
  await search.fill('GUIDE');
  assert.deepEqual(await titles(), ['Project Guidelines.pdf'], 'finds a file from the Assignments tab, ignoring case');
  assert.match(await page.locator('.list-pane ul.rows .row-meta').first().innerText(), /^File/, 'each hit says what kind it is');
  assert.deepEqual(await page.locator('.kinds button').evaluateAll((els) => els.map((e) => e.getAttribute('aria-pressed'))), i.kinds.map(() => 'false'), 'no kind is pressed while searching');
  await page.waitForTimeout(900);
  assert.deepEqual(await said(page), ['1 item in TEST 101.'], 'the number of hits is announced once');
  await search.fill('e');
  const many = await titles();
  assert.ok(many.length > 5 && [...many].sort((x, y) => x.localeCompare(y, undefined, { numeric: true })).join() === many.join(), `hits are sorted by title: ${many.join(', ')}`);
  await search.fill('zzz');
  assert.equal(await page.locator('.list-pane .empty').innerText(), 'Nothing in TEST 101 has “zzz” in its title.');
  await page.waitForTimeout(900);
  const heard = await said(page);
  record('functional', 'search: announcements while typing "e" then "zzz"', heard);
  assert.equal(heard.at(-1), 'Nothing in TEST 101 matches.', 'the empty result is announced');
  assert.ok(heard.length <= 2, `typing two searches made ${heard.length} announcements: ${JSON.stringify(heard)}`);
  await page.getByRole('button', { name: /^Files/ }).click();
  assert.equal(await search.inputValue(), '', 'choosing a kind clears the search');
  assert.deepEqual(await titles(), ['diagram.png', 'Project Guidelines.pdf', 'Standards Reference.pdf']);
  await search.fill('quiz');
  await page.locator('.list-pane ul.rows a').first().click();
  await page.locator('.detail-pane h1').waitFor();
  assert.equal(await page.locator('.detail-pane h1').innerText(), 'Quiz 1', 'a hit opens');
  assert.equal(await search.inputValue(), 'quiz', 'and the search stays while reading it');
  await context.close();
});

const NAV = ['Dates', 'To review', 'What changed', 'TEST 101', 'Settings'];

async function navLinks(page: Page) {
  return page.evaluate(() =>
    [...document.querySelectorAll('nav a')].map((el) => {
      const r = el.getBoundingClientRect();
      const first = (el.querySelector('.course-code') ?? el.querySelector('span') ?? el).textContent ?? '';
      return { text: first.trim(), href: el.getAttribute('href'), current: el.getAttribute('aria-current'), visible: r.width > 0 && r.height > 0 && r.right <= document.documentElement.clientWidth + 1 && r.left >= 0 };
    }),
  );
}

test('TC-INT-05 [stand-in] every page links to every feature, at 1280 and at 360', async () => {
  const a = await standardState(ctx);
  const i = await ids(a);
  const pages: [string, string, string][] = [
    ['Dates', '#/dates', 'Dates'],
    ['To review', '#/review', 'To review'],
    ['What changed', '#/changes', 'What changed'],
    ['a course page', `#/course/${i.course}`, 'TEST 101'],
    ["an item's detail", `#/course/${i.course}/${i.src['assignment:Homework 1']}`, 'TEST 101'],
    ["a date's detail", `#/dates/${i.ev.hw1}`, 'Dates'],
    ["a date's detail from To review", `#/review/${i.ev.final}`, 'To review'],
    ['Settings', '#/settings', 'Settings'],
    ['Help', '#/help', 'Help'],
  ];
  const problems: string[] = [];
  for (const width of [1280, 360]) {
    const { page, context } = await open(b, a, { width });
    for (const [name, hash, current] of pages) {
      await go(page, hash);
      const links = await navLinks(page);
      if (name === 'Help' && !links.some((l) => l.text === 'Help')) continue; // Help not built yet
      for (const want of NAV) {
        const l = links.find((x) => x.text === want);
        if (!l) problems.push(`${width}px, ${name}: no link to ${want}`);
        else if (!l.visible) problems.push(`${width}px, ${name}: the link to ${want} is not visible`);
      }
      const marked = links.filter((l) => l.current === 'page').map((l) => l.text);
      if (marked.join() !== current) problems.push(`${width}px, ${name}: marked as current: [${marked.join(', ')}], expected [${current}]`);
    }
    // Step 2: follow each link from each page (wide layout only; the links are the same elements).
    if (width === 1280) {
      for (const [name, hash] of pages) {
        for (const want of NAV) {
          await go(page, hash);
          const link = page.locator('nav a').filter({ hasText: want }).first();
          if (!(await link.count())) continue;
          await link.click();
          await settle(page);
          const h1 = await page.locator('main h1').first().innerText().catch(() => '(no heading)');
          if (h1 !== want) problems.push(`from ${name}, "${want}" opened a screen headed "${h1}"`);
          const cur = (await navLinks(page)).filter((l) => l.current === 'page').map((l) => l.text).join();
          if (cur !== want) problems.push(`from ${name}, after following "${want}" the link marked current is [${cur}]`);
        }
      }
    }
    await context.close();
  }
  record('functional', 'TC-INT-05 problems', problems);
  assert.deepEqual(problems, []);
});

test('TC-INT-05 a new account with no Canvas connected: only Settings is marked current', async () => {
  const { reset, signIn, STUDENT_B } = await import('../helpers.ts');
  await reset(ctx);
  const user: Api = await signIn(STUDENT_B);
  const { page, context } = await open(b, user);
  await page.getByRole('heading', { name: 'Settings' }).waitFor();
  const marked = (await navLinks(page)).filter((l) => l.current === 'page').map((l) => l.text);
  const hash = await page.evaluate(() => location.hash);
  await context.close();
  assert.deepEqual(marked, ['Settings'], `the account is shown Settings (address ${hash || '(none)'}) but the links marked current are [${marked.join(', ')}]`);
});

test('TC-INT-09 a help link on every page, leading to help for that page (skipped if Help is not built)', async (t) => {
  const a = await standardState(ctx);
  const i = await ids(a);
  const { page, context } = await open(b, a);
  if (!(await page.getByRole('link', { name: /help/i }).count())) {
    await context.close();
    return t.skip('no Help link on Dates');
  }
  const problems: string[] = [];
  const found: Record<string, unknown> = {};
  for (const [name, hash] of [['Dates', '#/dates'], ['To review', '#/review'], ['What changed', '#/changes'], ['a course page', `#/course/${i.course}`], ["an item's detail", `#/course/${i.course}/${i.src['assignment:Homework 1']}`], ["a date's detail", `#/dates/${i.ev.hw5}`], ['Settings', '#/settings']] as const) {
    for (const width of [1280, 360]) {
      await page.setViewportSize({ width, height: 900 });
      await go(page, hash);
      const links = page.getByRole('link', { name: /help/i });
      const n = await links.count();
      const visible = n ? await links.first().isVisible() : false;
      if (!n || !visible) problems.push(`${name} at ${width}: ${n ? 'help link not visible' : 'no help link'}`);
      if (n && width === 1280) {
        const href = await links.first().getAttribute('href');
        await links.first().click();
        await settle(page);
        const want = /course|item/.test(name) ? 'Course pages' : /date/i.test(name) ? 'Dates' : name;
        const section = await page.evaluate((w) => {
          const h = [...document.querySelectorAll('main h2')].find((x) => x.textContent === w);
          if (!h) return null;
          const r = h.getBoundingClientRect();
          return { topPx: Math.round(r.top), inWindow: r.top >= 0 && r.bottom <= innerHeight, focusIn: h.parentElement!.contains(document.activeElement) || document.activeElement === h };
        }, want);
        found[name] = { href, landedOn: await page.evaluate(() => location.hash), h1: await page.locator('main h1').first().innerText().catch(() => null), section: want, ...section };
        if (!section) problems.push(`${name}: help has no section headed "${want}"`);
        else if (!section.inWindow) problems.push(`${name}: the help link opens Help with the "${want}" section out of sight (${section.topPx}px from the top of an 900px window)`);
      }
    }
  }
  // The sign-in screen.
  const out = await open(b, null);
  const signinHelp = await out.page.getByRole('link', { name: /help/i }).count();
  if (!signinHelp) problems.push('sign-in screen: no help link');
  else {
    await out.page.getByRole('link', { name: /help/i }).first().click();
    await settle(out.page);
    found['sign-in'] = { landedOn: await out.page.evaluate(() => location.hash), h1: await out.page.locator('h1').first().innerText().catch(() => null), text: (await out.page.locator('body').innerText()).slice(0, 200) };
  }
  await out.context.close();
  record('functional', 'TC-INT-09 where help links lead', found);
  await context.close();
  assert.deepEqual(problems, []);
});

test('TC-INT-10 first-use walkthrough: appears once per screen, Skip/Done is remembered (skipped if not built)', async (t) => {
  const a = await connectedState(ctx);
  const i = await ids(a).catch(async () => ({ course: (await a.course()).id }) as any);
  const { page, context } = await open(b, a, { intro: 'keep' });
  const screens: [string, string][] = [['Dates', '#/dates'], ['To review', '#/review'], ['What changed', '#/changes'], ['a course page', `#/course/${i.course}`], ['Settings', '#/settings']];
  const card = page.locator('[data-intro]');
  if (!(await card.count())) {
    await context.close();
    return t.skip('no [data-intro] card on Dates for a fresh account');
  }
  const problems: string[] = [];
  const seen: Record<string, unknown> = {};
  for (const [n, [name, hash]] of screens.entries()) {
    await go(page, hash);
    if (!(await card.count())) {
      problems.push(`${name}: no walkthrough on first visit`);
      continue;
    }
    const steps: string[] = [];
    const buttons = async () => (await card.getByRole('button').allInnerTexts()).join(' / ');
    steps.push(`${(await card.innerText()).replace(/\s+/g, ' ').slice(0, 160)} [${await buttons()}]`);
    if (n % 2 === 0) {
      // Walk it to the end with Next, then Done.
      for (let guard = 0; guard < 12 && (await card.getByRole('button', { name: 'Next' }).count()); guard++) {
        await card.getByRole('button', { name: 'Next' }).click();
        await page.waitForTimeout(80);
        steps.push(`${(await card.innerText()).replace(/\s+/g, ' ').slice(0, 160)} [${await buttons()}]`);
      }
      if (await card.getByRole('button', { name: 'Back' }).count()) {
        await card.getByRole('button', { name: 'Back' }).click();
        await page.waitForTimeout(80);
        if (await card.getByRole('button', { name: 'Next' }).count()) await card.getByRole('button', { name: 'Next' }).click();
      }
      if (!(await card.getByRole('button', { name: 'Done' }).count())) problems.push(`${name}: no "Done" on the last step (buttons: ${await buttons()})`);
      else await card.getByRole('button', { name: 'Done' }).click();
    } else {
      if (!(await card.getByRole('button', { name: 'Skip' }).count())) problems.push(`${name}: no "Skip" (buttons: ${await buttons()})`);
      else await card.getByRole('button', { name: 'Skip' }).click();
    }
    seen[name] = steps;
    await page.waitForTimeout(200);
    if (await card.count()) problems.push(`${name}: the card is still there after ${n % 2 === 0 ? 'Done' : 'Skip'}`);
  }
  // Step 2: open each again, and after a reload.
  for (const pass of ['again', 'after a reload']) {
    if (pass !== 'again') await reload(page);
    for (const [name, hash] of screens) {
      await go(page, hash);
      if (await card.count()) problems.push(`${name}: the walkthrough started ${pass}`);
    }
  }
  record('functional', 'TC-INT-10 walkthrough steps', seen);
  await context.close();
  assert.deepEqual(problems, []);
});

test('The web fonts do not hold up the first paint (Google Fonts delayed by 6 s)', async () => {
  await (await import('../helpers.ts')).reset(ctx);
  const context = await b.chrome().newContext({ viewport: { width: 1280, height: 900 } });
  const page = await context.newPage();
  let fontRequests = 0;
  await page.route(/fonts\.(googleapis|gstatic)\.com/, async (route) => {
    fontRequests++;
    await new Promise((r) => setTimeout(r, 6000));
    await route.abort();
  });
  const t0 = Date.now();
  await page.goto(BASE, { waitUntil: 'commit' });
  await page.getByRole('button', { name: /sign in/i }).waitFor({ timeout: 15_000 });
  const shownAfter = Date.now() - t0;
  const family = await page.locator('h1').evaluate((el) => getComputedStyle(el).fontFamily);
  record('functional', 'fonts delayed 6 s: sign-in form visible after (ms)', { shownAfter, fontRequests, family });
  await context.close();
  assert.ok(fontRequests > 0, 'the page asked for its fonts');
  assert.ok(shownAfter < 3000, `with the font stylesheet held for 6 s the sign-in form took ${shownAfter} ms to appear`);
});
