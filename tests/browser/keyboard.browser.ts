// TC-INT-06 (UI-2): the app with the keyboard alone. Nothing here clicks: every action is Tab, Shift+Tab,
// Enter, Space, arrow keys or typing. What was observed (tab order, where focus went after each action,
// how many presses a control took to reach) is written to tests/browser/results/keyboard.json.

import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { test } from 'node:test';
import type { Page } from 'playwright-core';
import { connectedState, EV, one, reset, standardState, STUDENT_A, TOKEN_A } from '../helpers.ts';
import { browserSuite, go, open, record, settle, SHOTS, snapshotUnfocused, stop, tabUntil, tabWalk, unreachable, type Stop } from './harness.ts';
import { ids, show, standardScreens } from './screens.ts';

const b = browserSuite();
const ctx = b.ctx;
const rec = (key: string, value: unknown) => record('keyboard', key, value);
const where = async (page: Page) => {
  const s = await stop(page);
  return s ? `${s.pane ?? 'page'}: ${s.tag} "${s.name}"` : 'nothing (the document body)';
};
/** Where focus is now, and where one more Tab takes it. (Chrome resumes from where a removed control was; other browsers may start from the top.) */
const whereThenTab = async (page: Page) => {
  const now = await where(page);
  await page.keyboard.press('Tab');
  return `${now}; the next Tab lands on ${await where(page)}`;
};
const named = (re: RegExp, pane?: string) => (s: Stop) => re.test(s.name) && (!pane || s.pane === pane);
const top = (page: Page) =>
  page.evaluate(() => {
    (document.activeElement as HTMLElement | null)?.blur?.();
    document.body.tabIndex = -1;
    document.body.focus();
    document.body.removeAttribute('tabindex');
  });

test('TC-INT-06 sign in and connect Canvas with the keyboard alone', async () => {
  await reset(ctx);
  const { page, context } = await open(b, null);
  await page.getByRole('button', { name: /sign in/i }).waitFor();
  rec('sign-in: tab order', (await tabWalk(page)).map((s) => `${s.tag} "${s.name}"${s.indicator ? '' : ' NO FOCUS INDICATOR'}`));
  await top(page);
  assert.ok((await tabUntil(page, (s) => s.tag === 'input[email]', { max: 10 })) > 0, 'the address field can be reached');
  await page.keyboard.type(STUDENT_A);
  await page.keyboard.press('Enter');
  await page.getByRole('heading', { name: 'Settings' }).waitFor();
  await settle(page);

  // A new account lands on Settings. If the first-use card is there, where is it, and can it be passed?
  const card = page.locator('[data-intro]');
  if (await card.count()) {
    await top(page);
    const presses = await tabUntil(page, (s) => s.inIntro, { max: 40 });
    rec('new account: Tab presses from the top of the page to the walkthrough card', presses);
    assert.ok(presses > 0, 'the walkthrough card can be reached with Tab');
    assert.ok((await tabUntil(page, (s) => s.inIntro && s.name === 'Skip', { max: 6 })) >= 0 || (await stop(page))?.name === 'Skip', '"Skip" can be reached');
    await page.keyboard.press('Enter');
    await page.waitForTimeout(200);
    assert.equal(await card.count(), 0, 'Enter on "Skip" dismisses the card');
    rec('new account: focus after "Skip"', await whereThenTab(page));
  }

  await top(page);
  const presses = await tabUntil(page, named(/^Canvas access token/), { max: 40 });
  rec('new account: Tab presses from the top of the page to the Canvas token field', presses);
  assert.ok(presses > 0, 'the Canvas token field can be reached');
  await page.keyboard.type(TOKEN_A);
  await page.keyboard.press('Enter');
  await page.waitForFunction(() => /Connected to |Checking Canvas|Checked /.test(document.body.textContent ?? ''), null, { timeout: 20_000 });
  await settle(page);
  rec('connect Canvas: what is on screen once the token is accepted', { heading: await page.locator('main h1').first().innerText(), address: await page.evaluate(() => location.hash || '(none)'), saysConnected: await page.getByText(/^Connected to /).count(), alertsOrStatus: await page.locator('main [role=alert], main [role=status], main [aria-live]').allInnerTexts() });
  rec('connect Canvas: focus after the token is accepted', await whereThenTab(page));
  assert.equal((await (await import('../helpers.ts')).signIn(STUDENT_A).then((u) => u.json('/api/me'))).canvas_connected, true, 'Canvas is connected');
  await context.close();
});

test('TC-INT-06 step 1 [stand-in] every Tab stop on every main screen has a visible focus indicator, and nothing is unreachable', async () => {
  const a = await standardState(ctx);
  const i = await ids(a);
  const noRing = new Map<string, Set<string>>();
  const clipped = new Map<string, Set<string>>();
  const hidden: string[] = [];
  const missed: string[] = [];
  const order: Record<string, string[]> = {};
  for (const width of [1280, 360]) {
    const { page, context } = await open(b, a, { width, height: 800 });
    for (const s of standardScreens(i).filter((x) => x.main)) {
      await show(page, s);
      const stops = await tabWalk(page);
      order[`${s.name}@${width}`] = stops.map((x) => `${x.pane}: ${x.tag}${x.role ? `[${x.role}]` : ''} "${x.name}"`);
      let lastInput = '';
      for (const x of stops) {
        // A date or time field is several stops (month, day, year, picker); Chrome draws its own ring inside. Judge the field once.
        const key = `${x.tag} "${x.name.replace(/\d+/g, 'N')}"`;
        const inner = /^input\[(date|time)\]/.test(x.tag) && lastInput === key;
        lastInput = key;
        if (!x.indicator && !inner) (noRing.get(key) ?? noRing.set(key, new Set()).get(key)!).add(`${s.name}@${width}`);
        if (x.clipped) (clipped.get(`${key}: ${x.clipped}`) ?? clipped.set(`${key}: ${x.clipped}`, new Set()).get(`${key}: ${x.clipped}`)!).add(`${s.name}@${width}`);
        if (x.obscured) hidden.push(`${s.name}@${width}: ${key} ${x.obscured}`);
      }
      for (const m of await unreachable(page, stops)) missed.push(`${s.name}@${width}: "${m}"`);
    }
    await context.close();
  }
  const flat = (m: Map<string, Set<string>>) => [...m].map(([k, v]) => `${k}  (${[...v].slice(0, 4).join(', ')}${v.size > 4 ? `, and ${v.size - 4} more` : ''})`);
  rec('tab order by screen', order);
  rec('controls with no visible focus indicator', flat(noRing));
  rec('controls whose focus outline is cut off by a box around them', flat(clipped));
  rec('controls that take focus while covered or off-screen', hidden);
  rec('visible controls Tab never reached', missed);
  assert.deepEqual({ noIndicator: flat(noRing), tabNeverReached: missed, focusedWhileHidden: hidden, outlineFullyCutOff: flat(clipped).filter((c) => /top\+bottom/.test(c)) }, { noIndicator: [], tabNeverReached: [], focusedWhileHidden: [], outlineFullyCutOff: [] });
});

test('TC-INT-06 step 1: pictures of the focus indicator on a month item, the Month/List switch and a list row', async () => {
  const a = await standardState(ctx);
  const { page, context } = await open(b, a);
  await snapshotUnfocused(page);
  await top(page);
  await tabUntil(page, (s) => s.role === 'tab' && s.name === 'Month');
  await page.locator('.dates-head').screenshot({ path: resolve(SHOTS, 'focus-month-tab.png') });
  await tabUntil(page, named(/Homework 1,/));
  await page.locator('.grid').screenshot({ path: resolve(SHOTS, 'focus-month-item-homework-1.png') });
  const pillOutline = (await stop(page))!.outline;
  await top(page);
  await tabUntil(page, (s) => s.role === 'tab' && s.name === 'List');
  await page.keyboard.press('Enter');
  await tabUntil(page, named(/^Homework 1/, 'list'));
  await page.locator('.list-pane').screenshot({ path: resolve(SHOTS, 'focus-list-row-homework-1.png') });
  await context.close();
  assert.doesNotMatch(pillOutline, /rgba\(0, 0, 0, 0\)|^none/, `the focused month item's outline is "${pillOutline}": invisible`);
});

test('TC-INT-06 step 2 [stand-in] confirm EV-7 from To review with the keyboard', async () => {
  const a = await standardState(ctx);
  const { page, context } = await open(b, a);
  await top(page);
  assert.ok((await tabUntil(page, named(/^To review/, 'rail'), { max: 20 })) > 0);
  await page.keyboard.press('Enter');
  await page.getByRole('heading', { name: 'To review' }).waitFor();
  rec('To review: focus after opening it from the rail', await where(page));
  const presses = await tabUntil(page, named(/^Confirm$/, 'list'), { max: 30 });
  assert.ok(presses > 0, '"Confirm" can be reached');
  rec('To review: what precedes "Confirm" tells a keyboard user which date it confirms', await page.evaluate(() => ({ buttonName: document.activeElement?.getAttribute('aria-label') ?? document.activeElement?.textContent, describedBy: document.activeElement?.getAttribute('aria-describedby') ?? null })));
  await page.keyboard.press('Enter');
  await page.getByText('Nothing to review.').waitFor();
  assert.equal(one(await a.events(), EV.final).user_status, 'confirmed', 'EV-7 is confirmed');
  rec('To review: focus after "Confirm" (the row disappears)', await whereThenTab(page));
  rec('To review: confirmation announced (aria-live / role=status in the list pane)', await page.evaluate(() => Boolean(document.querySelector('.list-pane [aria-live], .list-pane [role=status]'))));
  await context.close();
});

test('TC-INT-06 step 3 [stand-in] open EV-5 from the month, edit its date and save, with the keyboard', async () => {
  const a = await standardState(ctx);
  const { page, context } = await open(b, a);
  const notes: Record<string, unknown> = {};
  await top(page);
  notes['Tab presses from the top of Dates to Homework 5 in the month'] = await tabUntil(page, named(/Homework 5/, 'list'));
  await page.keyboard.press('Enter');
  await page.locator('.detail-pane h1').waitFor();
  notes['focus after opening the date'] = await where(page);
  const toEdit = await tabUntil(page, named(/^Edit$/, 'detail'));
  notes['Tab presses from the opened item to "Edit" in the detail pane'] = toEdit;
  assert.ok(toEdit > 0, '"Edit" can be reached');
  await page.keyboard.press('Enter');
  await page.locator('form.edit').waitFor();
  notes['focus after pressing "Edit" (the button is replaced by the form)'] = await whereThenTab(page);
  if ((await stop(page))?.name !== 'Title') assert.ok((await tabUntil(page, named(/^Title$/, 'detail'), { max: 60 })) > 0, 'the Title field can be reached');
  assert.ok((await tabUntil(page, (s) => s.tag === 'input[date]', { max: 3 })) > 0, 'the Date field follows');
  const [y, m, d] = ctx.date(11).split('-');
  await page.keyboard.type(`${m}${d}${y}`);
  assert.equal(await page.locator('form.edit input[type=date]').inputValue(), ctx.date(11), 'the date can be typed');
  assert.ok((await tabUntil(page, named(/^Save changes$/), { max: 12 })) > 0, '"Save changes" can be reached');
  await page.keyboard.press('Enter');
  await page.locator('form.edit').waitFor({ state: 'detached' });
  assert.equal(one(await a.events(), EV.hw5).date, ctx.date(11), 'the edit is saved');
  notes['focus after "Save changes" (the form is removed)'] = await whereThenTab(page);
  // Escape in the form.
  await top(page);
  await tabUntil(page, named(/^Edit$/, 'detail'));
  await page.keyboard.press('Enter');
  await tabUntil(page, named(/^Title$/, 'detail'));
  await page.keyboard.press('Escape');
  await page.waitForTimeout(150);
  notes['Escape closes the edit form'] = (await page.locator('form.edit').count()) === 0;
  rec('edit a date', notes);
  await context.close();
});

test('TC-INT-06 [stand-in] reject, undo and confirm a date from its detail pane with the keyboard', async () => {
  const a = await standardState(ctx);
  const i = await ids(a);
  const { page, context } = await open(b, a, { hash: `#/dates/${i.ev.quiz1}` });
  const notes: Record<string, unknown> = {};
  const status = async () => one(await a.events(), EV.quiz1).user_status;
  await top(page);
  assert.ok((await tabUntil(page, named(/^Not a real date$/, 'detail'))) > 0);
  await page.keyboard.press('Enter');
  await page.getByText('You removed this.').waitFor();
  assert.equal(await status(), 'rejected');
  notes['focus after "Not a real date" (that button is removed)'] = await whereThenTab(page);
  notes['after rejecting from Dates, is the item still in the list beside it'] = await page.locator(`a[href="#/dates/${i.ev.quiz1}"]`).count();
  await top(page);
  assert.ok((await tabUntil(page, named(/^Undo my decision$/, 'detail'))) > 0);
  await page.keyboard.press('Space');
  await page.getByText('On your calendar.').waitFor();
  assert.equal(await status(), null);
  notes['focus after "Undo my decision" (that button is removed)'] = await whereThenTab(page);
  rec('reject and undo', notes);
  await context.close();
});

test('TC-INT-06 step 4 [stand-in] Month, List, Earlier, Later, Today answer Enter and Space; what the tab and grid roles promise', async () => {
  const a = await standardState(ctx);
  const { page, context } = await open(b, a);
  const heading = () => page.locator('.month-nav h2').innerText();
  const start = await heading();
  await top(page);
  await tabUntil(page, (s) => s.role === 'tab' && s.name === 'List');
  await page.keyboard.press('Enter');
  assert.equal(await page.getByRole('tab', { name: 'List' }).getAttribute('aria-selected'), 'true', 'List answers Enter');
  await page.keyboard.press('Shift+Tab');
  await page.keyboard.press('Space');
  assert.equal(await page.getByRole('tab', { name: 'Month' }).getAttribute('aria-selected'), 'true', 'Month answers Space');
  await tabUntil(page, named(/^Next month$/));
  await page.keyboard.press('Enter');
  assert.notEqual(await heading(), start, 'Later answers Enter');
  await page.keyboard.press('Space');
  await tabUntil(page, named(/^Previous month$/), { back: true });
  await page.keyboard.press('Space');
  await tabUntil(page, named(/^Today$/));
  await page.keyboard.press('Enter');
  assert.equal(await heading(), start, 'Earlier answers Space and Today answers Enter');
  rec('month: is the change of month announced (aria-live on the month heading)', await page.evaluate(() => Boolean(document.querySelector('.month-nav h2')?.closest('[aria-live], [role=status]'))));

  // What role="tablist" promises (WAI-ARIA Authoring Practices, Tabs): arrow keys move between tabs, one tab stop, each tab controls a tabpanel.
  const problems: string[] = [];
  await top(page);
  await tabUntil(page, (s) => s.role === 'tab' && s.name === 'Month');
  await page.keyboard.press('ArrowRight');
  const afterArrow = await stop(page);
  if (afterArrow?.name !== 'List') problems.push(`tablist "View": ArrowRight on the Month tab leaves focus on "${afterArrow?.name}" (expected to move to List)`);
  await page.keyboard.press('End');
  const tabs = await page.evaluate(() => ({
    stops: [...document.querySelectorAll('[role=tablist] [role=tab]')].filter((t) => (t as HTMLElement).tabIndex >= 0).length,
    controls: [...document.querySelectorAll('[role=tab]')].map((t) => t.getAttribute('aria-controls')),
    panels: document.querySelectorAll('[role=tabpanel]').length,
  }));
  if (tabs.stops > 1) problems.push(`tablist "View": both tabs are Tab stops (${tabs.stops}); the pattern has one, with arrows moving between tabs`);
  if (!tabs.panels) problems.push('tablist "View": there is no role="tabpanel", and the tabs have no aria-controls');

  // What role="grid" promises (Grid pattern): arrow keys move between cells; a cell or its content is focusable.
  await tabUntil(page, named(/Homework 1,/));
  const before = (await stop(page))!.name;
  const moved: string[] = [];
  for (const key of ['ArrowRight', 'ArrowDown', 'ArrowLeft', 'ArrowUp', 'Home', 'End', 'PageDown']) {
    await page.keyboard.press(key);
    const now = (await stop(page))?.name;
    if (now !== before) moved.push(key);
  }
  if (!moved.length) problems.push('grid (month): arrow keys, Home, End and Page Down do nothing; the only way through the month is Tab from item to item, and empty days cannot be reached at all');
  const grid = await page.evaluate(() => ({
    label: document.querySelector('[role=grid]')?.getAttribute('aria-label') ?? document.querySelector('[role=grid]')?.getAttribute('aria-labelledby') ?? null,
    focusableCells: document.querySelectorAll('[role=gridcell][tabindex]').length,
    todayMarked: document.querySelector('.day-cell.today')?.getAttribute('aria-current') ?? document.querySelector('.day-cell.today .day-num')?.getAttribute('aria-current') ?? null,
    todayLabel: document.querySelector('.day-cell.today .day-num')?.getAttribute('aria-label'),
    selected: document.querySelectorAll('[role=gridcell][aria-selected]').length,
  }));
  if (!grid.label) problems.push('grid (month): the grid has no accessible name');
  if (!grid.todayMarked) problems.push(`grid (month): today is marked only by a filled circle; nothing in the markup says so (the day's label is "${grid.todayLabel}")`);
  rec('roles: tablist and grid', { tabs, grid, problems });
  await context.close();
  assert.deepEqual(problems, []);
});

test('TC-INT-06 step 5 [stand-in] Settings: the course checkbox, a confirmation, signing out', async () => {
  const a = await standardState(ctx);
  const { page, context } = await open(b, a, { hash: '#/settings' });
  const dialogs: string[] = [];
  page.on('dialog', (d) => {
    dialogs.push(`${d.type()}: ${d.message()}`);
    void d.dismiss();
  });
  await top(page);
  assert.ok((await tabUntil(page, (s) => s.tag === 'input[checkbox]')) > 0, 'the course checkbox can be reached');
  await page.keyboard.press('Space');
  await page.waitForFunction(() => !(document.querySelector('.toggles input') as HTMLInputElement).checked);
  await settle(page);
  assert.equal((await a.course()).enabled, false, 'Space switches the course off');
  rec('settings: focus after switching a course off', await where(page));
  if ((await stop(page))?.tag !== 'input[checkbox]') {
    await top(page);
    await tabUntil(page, (s) => s.tag === 'input[checkbox]');
  }
  await page.keyboard.press('Space');
  await page.waitForFunction(() => (document.querySelector('.toggles input') as HTMLInputElement).checked);
  await settle(page);
  assert.equal((await a.course()).enabled, true, 'Space switches it on again');

  await top(page);
  assert.ok((await tabUntil(page, named(/^Disconnect Canvas$/))) > 0);
  await page.keyboard.press('Enter');
  await page.waitForTimeout(200);
  assert.deepEqual(dialogs, ['confirm: Disconnect Canvas? Easel keeps what it has already read but stops checking for changes.'], 'Enter raises the confirmation (a native dialog, which the keyboard can answer)');
  assert.ok((await tabUntil(page, named(/^Delete my account$/))) > 0);
  await page.keyboard.press('Enter');
  await page.waitForTimeout(200);
  assert.equal(dialogs.length, 2, '"Delete my account" asks first');
  assert.ok((await tabUntil(page, named(/^Sign out$/), { back: true })) > 0);
  await page.keyboard.press('Enter');
  await page.getByRole('button', { name: /sign in/i }).waitFor();
  assert.equal((await a.get('/api/me')).status, 401, 'signed out');
  await context.close();
});

test('TC-INT-06 [stand-in] course screen: kind tabs, search, open an item, reach its detail', async () => {
  const a = await standardState(ctx);
  const i = await ids(a);
  const { page, context } = await open(b, a);
  const notes: Record<string, unknown> = {};
  await top(page);
  await tabUntil(page, named(/^TEST 101/, 'rail'));
  await page.keyboard.press('Enter');
  await page.getByRole('tablist', { name: 'Kind of item' }).waitFor();
  notes['focus after opening the course from the rail'] = await where(page);
  await tabUntil(page, (s) => s.role === 'tab' && /^Assignments/.test(s.name));
  await page.keyboard.press('ArrowRight');
  notes['ArrowRight on the Assignments tab moves focus to'] = (await stop(page))?.name;
  await tabUntil(page, (s) => s.role === 'tab' && /^Files/.test(s.name));
  await page.keyboard.press('Space');
  assert.equal(await page.getByRole('tab', { name: /^Files/ }).getAttribute('aria-selected'), 'true', 'a kind tab answers Space');
  notes['Tab stops in the kind tablist'] = await page.evaluate(() => [...document.querySelectorAll('.kinds [role=tab]')].filter((t) => (t as HTMLElement).tabIndex >= 0).length);
  await tabUntil(page, (s) => s.tag === 'input[search]');
  await page.keyboard.type('quiz');
  await page.waitForTimeout(150);
  assert.equal(await page.locator('.list-pane ul.rows a').count(), 1, 'typing filters');
  await page.keyboard.press('Tab');
  assert.match((await stop(page))?.name ?? '', /^Quiz 1/, 'the hit follows the search box');
  await page.keyboard.press('Enter');
  await page.locator('.detail-pane h1').waitFor();
  notes['focus after opening an item'] = await where(page);
  notes['Tab presses from the opened row to the first control in its detail pane'] = await tabUntil(page, (s) => s.pane === 'detail');
  // With the whole Assignments list between the row and the pane:
  await go(page, `#/course/${i.course}`);
  notes['search text still in the box after going back to the course from its item'] = await page.getByRole('searchbox').inputValue();
  await top(page);
  await tabUntil(page, (s) => s.role === 'tab' && /^Assignments/.test(s.name), { max: 30 });
  await page.keyboard.press('Enter'); // choosing a kind clears the search
  assert.ok((await tabUntil(page, named(/^Homework 3/, 'list'), { max: 30 })) > 0, 'the first assignment row can be reached');
  await page.keyboard.press('Enter');
  await page.locator('.detail-pane h1').waitFor({ timeout: 5000 });
  notes['Assignments: Tab presses from the first row, opened, to its detail pane (the fixture has 5 rows; a real course has dozens)'] = await tabUntil(page, (s) => s.pane === 'detail');
  notes['is there a way to jump to the detail pane (skip link, or focus moved there)'] = await page.evaluate(() => Boolean(document.querySelector('a[href^="#"][class*=skip], [data-skip]')));
  rec('course screen', notes);
  await context.close();
  assert.equal(notes['ArrowRight on the Assignments tab moves focus to'] === undefined ? '' : String(notes['ArrowRight on the Assignments tab moves focus to']).replace(/ \d+$/, ''), 'Announcements', 'tablist "Kind of item": ArrowRight moves to the next tab, as role="tablist" promises');
});

test('TC-INT-06 a PDF item: Tab passes through the PDF and reaches the links after it', async () => {
  const a = await connectedState(ctx);
  const i = await ids(a).catch(async () => ({ course: (await a.course()).id, src: Object.fromEntries((await a.sources()).map((s: any) => [`${s.kind}:${s.title}`, s.id])) }) as any);
  const { page, context } = await open(b, a, { hash: `#/course/${i.course}/${i.src['file:Project Guidelines.pdf']}` });
  await page.locator('iframe.pdf').waitFor();
  await page.waitForTimeout(1500);
  await top(page);
  await tabUntil(page, named(/^Open in Canvas$/, 'detail'));
  const trail: string[] = [];
  let reached = false;
  for (let n = 0; n < 60 && !reached; n++) {
    await page.keyboard.press('Tab');
    const s = await stop(page);
    trail.push(s ? `${s.tag} "${s.name}"` : 'body');
    reached = Boolean(s && s.tag === 'a' && /^(Homework 1|Week 1)$/.test(s.name));
  }
  rec('PDF item: stops after "Open in Canvas"', { reached, presses: trail.length, trail: trail.slice(0, 12) });
  await context.close();
  assert.ok(reached, `60 Tab presses after "Open in Canvas" never reached the "Linked from" links below the PDF; focus went: ${[...new Set(trail)].join(' -> ')}`);
});

test('TC-INT-06 the calendar link: Copy and Replace with the keyboard', async () => {
  const a = await connectedState(ctx);
  const old = await a.feedUrl();
  const { page, context } = await open(b, a, { clipboard: true });
  await page.locator('section.feed').waitFor();
  page.on('dialog', (d) => void d.accept());
  await top(page);
  assert.ok((await tabUntil(page, named(/^Copy link$/))) > 0);
  await page.keyboard.press('Enter');
  await page.getByRole('button', { name: 'Copied' }).waitFor({ timeout: 1000 });
  assert.equal(await page.evaluate(() => navigator.clipboard.readText()), old);
  rec('calendar link: focus after "Copy link"', await where(page));
  assert.ok((await tabUntil(page, named(/^Replace link$/))) > 0);
  await page.keyboard.press('Space');
  await page.waitForFunction((o) => (document.querySelector('section.feed input') as HTMLInputElement).value !== o, old);
  assert.notEqual(await a.feedUrl(), old, 'the link was replaced');
  rec('calendar link: focus after "Replace link"', await where(page));
  await context.close();
});

test('TC-INT-06 [stand-in] at 360 px: opening a date and going back keep the keyboard user oriented', async () => {
  const a = await standardState(ctx);
  const { page, context } = await open(b, a, { width: 360, height: 800 });
  const notes: Record<string, unknown> = {};
  await top(page);
  await tabUntil(page, named(/Homework 1,/, 'list'));
  await page.keyboard.press('Enter');
  await page.locator('.detail-pane h1').waitFor();
  const opened = await stop(page);
  notes['focus after opening a date (the list is hidden in the narrow layout)'] = await whereThenTab(page);
  notes['scroll position after opening (px from top)'] = await page.evaluate(() => Math.round(scrollY));
  notes['detail heading visible in the window without scrolling'] = await page.evaluate(() => {
    const r = document.querySelector('.detail-pane h1')!.getBoundingClientRect();
    return r.top >= 0 && r.bottom <= innerHeight;
  });
  await top(page);
  const toBack = await tabUntil(page, named(/^Back to dates$/));
  assert.ok(toBack > 0, '"Back to dates" can be reached');
  await page.keyboard.press('Enter');
  await page.locator('[role=grid]').waitFor();
  notes['focus after "Back to dates"'] = await whereThenTab(page);
  rec('narrow layout', notes);
  await context.close();
  assert.ok(opened && opened.pane === 'detail', `after opening a date at 360 px, focus is on ${opened ? `${opened.pane}: "${opened.name}"` : 'nothing'}: the control that had focus is hidden with the list, and focus falls to the document body (then: ${notes['focus after opening a date (the list is hidden in the narrow layout)']})`);
});

test('TC-INT-10 the walkthrough card with the keyboard (skipped if not built)', async (t) => {
  const a = await connectedState(ctx);
  const { page, context } = await open(b, a, { intro: 'keep' });
  const card = page.locator('[data-intro]');
  if (!(await card.count())) {
    await context.close();
    return t.skip('no [data-intro] card');
  }
  const notes: Record<string, unknown> = {};
  notes['focus when the card appears'] = await where(page);
  notes['card role / label / live'] = await card.first().evaluate((el) => ({ tag: el.tagName, role: el.getAttribute('role'), label: el.getAttribute('aria-label') ?? el.getAttribute('aria-labelledby'), live: el.getAttribute('aria-live') }));
  await top(page);
  const to = await tabUntil(page, (s) => s.inIntro, { max: 60 });
  notes['Tab presses from the top of Dates to the first button of the card'] = to;
  assert.ok(to > 0, 'the card can be reached with Tab');
  const trail: string[] = [];
  const onAdvance = (x: Stop | null) => Boolean(x && x.inIntro && (x.name === 'Next' || x.name === 'Done'));
  for (let n = 0; n < 12 && (await card.count()); n++) {
    if (!onAdvance(await stop(page))) {
      trail.push(`focus is not on Next/Done: ${await where(page)}`);
      if ((await tabUntil(page, onAdvance, { max: 8 })) < 0) {
        await top(page);
        if ((await tabUntil(page, onAdvance, { max: 60 })) < 0) break;
      }
    }
    const pressed = (await stop(page))!.name;
    await page.keyboard.press('Enter');
    await page.waitForTimeout(150);
    trail.push(`Enter on "${pressed}" -> focus ${await where(page)}`);
  }
  notes['focus after "Done", and the next Tab'] = await whereThenTab(page);
  notes['walking the card with Enter'] = trail;
  notes['card gone after Done'] = (await card.count()) === 0;
  rec('walkthrough', notes);
  await context.close();
  assert.equal(notes['card gone after Done'], true, 'the card can be finished with the keyboard');
});
