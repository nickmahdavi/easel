// TC-INT-06 (UI-2): the app with the keyboard alone. Nothing here clicks: every action is Tab, Shift+Tab,
// Enter, Space, Escape or typing. What was observed (tab order, where focus went after each action, what
// the live region said, how many presses a control took to reach) is written to
// tests/browser/results/keyboard.json.
//
// Second round: the build now moves focus by script (to the detail heading when a detail opens, to <main>
// when a screen changes) and speaks through one live region. These tests check each of those claims.

import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { test } from 'node:test';
import type { Page } from 'playwright-core';
import { connectedState, EV, one, reset, signIn, standardState, STUDENT_A, STUDENT_B, TOKEN_A } from '../helpers.ts';
import { accName, browserSuite, go, open, record, said, settle, SHOTS, snapshotUnfocused, stop, tabUntil, tabWalk, unreachable, watchLive, type Stop } from './harness.ts';
import { ids, show, standardScreens } from './screens.ts';

const b = browserSuite();
const ctx = b.ctx;
const rec = (key: string, value: unknown) => record('keyboard', key, value);
const where = async (page: Page) => {
  const s = await stop(page);
  return s ? `${s.pane ?? 'page'}: ${s.tag} "${s.name.slice(0, 40)}"` : 'nothing (the document body)';
};
/** Where focus is now, and where one more Tab takes it. */
const whereThenTab = async (page: Page) => {
  const now = await where(page);
  await page.keyboard.press('Tab');
  return `${now}; the next Tab lands on ${await where(page)}`;
};
const named = (re: RegExp, pane?: string) => (s: Stop) => re.test(s.name) && (!pane || s.pane === pane);
const toggleNamed = (name: RegExp) => (s: Stop) => s.tag === 'button' && s.pressed !== null && name.test(s.name);
const top = (page: Page) =>
  page.evaluate(() => {
    (document.activeElement as HTMLElement | null)?.blur?.();
    document.body.tabIndex = -1;
    document.body.focus();
    document.body.removeAttribute('tabindex');
  });
/** Give script-moved focus (requestAnimationFrame) and React time to land. */
const land = (page: Page) => page.waitForTimeout(250);
const focusIs = async (page: Page, selector: string) => page.evaluate((sel) => document.activeElement === document.querySelector(sel), selector);

test('TC-INT-06 sign in and connect Canvas with the keyboard alone', async () => {
  await reset(ctx);
  const { page, context } = await open(b, null);
  await page.getByRole('button', { name: /sign in/i }).waitFor();
  rec('sign-in: tab order', (await tabWalk(page)).map((s) => `${s.tag} "${s.name}"${s.indicator ? '' : ' NO FOCUS INDICATOR'}`));
  rec('sign-in: document.title', await page.title());
  await top(page);
  assert.ok((await tabUntil(page, (s) => s.tag === 'input[email]', { max: 10 })) > 0, 'the address field can be reached');
  await page.keyboard.type(STUDENT_A);
  await page.keyboard.press('Enter');
  await page.getByRole('heading', { name: 'Settings' }).waitFor();
  await settle(page);
  const problems: string[] = [];

  // A new account lands on Settings with the first-use card.
  rec('new account: focus when Settings appears, and the first Tab', await whereThenTab(page));
  const card = page.locator('[data-intro]');
  if (await card.count()) {
    await top(page);
    const presses = await tabUntil(page, (s) => s.inIntro, { max: 40 });
    rec('new account: Tab presses from the top of the page to the walkthrough card', presses);
    assert.ok(presses > 0, 'the walkthrough card can be reached with Tab');
    if ((await stop(page))?.name !== 'Skip') assert.ok((await tabUntil(page, (s) => s.inIntro && s.name === 'Skip', { max: 6 })) > 0, '"Skip" can be reached');
    await page.keyboard.press('Enter');
    await land(page);
    assert.equal(await card.count(), 0, 'Enter on "Skip" dismisses the card');
    if (!(await focusIs(page, 'main'))) problems.push(`after "Skip" focus is on ${await where(page)}, not <main>`);
    rec('new account: focus after "Skip"', await whereThenTab(page));
  }

  await top(page);
  const presses = await tabUntil(page, named(/^Canvas access token/), { max: 40 });
  rec('new account: Tab presses from the top of the page to the Canvas token field', presses);
  assert.ok(presses > 0, 'the Canvas token field can be reached');
  await watchLive(page);
  await page.keyboard.type(TOKEN_A);
  await page.keyboard.press('Enter');
  await page.waitForFunction(() => /Connected to |Checking Canvas|Checked /.test(document.body.textContent ?? ''), null, { timeout: 20_000 });
  await settle(page);
  await land(page);
  const heard = await said(page);
  rec('connect Canvas: what is on screen once the token is accepted', { heading: await page.locator('main h1').first().innerText(), title: await page.title(), address: await page.evaluate(() => location.hash || '(none)'), heard });
  if (heard.filter((h) => h === 'Canvas connected. Easel is reading your courses.').length !== 1) problems.push(`"Canvas connected. Easel is reading your courses." was announced ${heard.filter((h) => /Canvas connected/.test(h)).length} times; live region said ${JSON.stringify(heard)}`);
  if (!(await focusIs(page, 'main'))) problems.push(`after connecting Canvas (the app moves to Dates) focus is on ${await where(page)}, not <main>`);
  rec('connect Canvas: focus after the token is accepted', await whereThenTab(page));
  assert.equal((await signIn(STUDENT_A).then((u) => u.json('/api/me'))).canvas_connected, true, 'Canvas is connected');
  await context.close();
  assert.deepEqual(problems, []);
});

test('TC-INT-06 step 1 [stand-in] every Tab stop on every main screen has a visible focus indicator, and nothing is unreachable', async () => {
  const a = await standardState(ctx);
  const i = await ids(a);
  const noRing = new Map<string, Set<string>>();
  const clipped = new Map<string, Set<string>>();
  const hidden: string[] = [];
  const missed: string[] = [];
  const firstStop: string[] = [];
  const order: Record<string, string[]> = {};
  for (const width of [1280, 360]) {
    const { page, context } = await open(b, a, { width, height: 800 });
    for (const s of standardScreens(i).filter((x) => x.main)) {
      await show(page, s);
      const stops = await tabWalk(page);
      order[`${s.name}@${width}`] = stops.map((x) => `${x.pane}: ${x.tag}${x.pressed !== null ? `[pressed=${x.pressed}]` : ''} "${x.name}"`);
      if (stops[0]?.name !== 'Skip to content') firstStop.push(`${s.name}@${width}: the first Tab stop is "${stops[0]?.name}", not "Skip to content"`);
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
  partlyClipped = flat(clipped).filter((c) => !/top\+bottom/.test(c));
  rec('controls that take focus while covered or off-screen', hidden);
  rec('visible controls Tab never reached', missed);
  assert.deepEqual({ noIndicator: flat(noRing), tabNeverReached: missed, focusedWhileHidden: hidden, outlineFullyCutOff: flat(clipped).filter((c) => /top\+bottom/.test(c)), firstStop }, { noIndicator: [], tabNeverReached: [], focusedWhileHidden: [], outlineFullyCutOff: [], firstStop: [] });
});

/** Filled by the walk above: focus outlines cut off on some side but not fully (those fail the walk itself). */
let partlyClipped: string[] | null = null;

test('TC-INT-06 step 2: no focus outline is cut off on any side', { todo: 'known defect: the focus outline of Dates list rows is cut off left and right by main.list-pane' }, () => {
  assert.ok(partlyClipped, 'the tab walk did not finish, so there is nothing to judge');
  assert.deepEqual(partlyClipped, []);
});

test('TC-INT-06 step 1: pictures of the focus indicator on a month item, the Month/List switch, a list row and the off-screen Back link', async () => {
  const a = await standardState(ctx);
  const { page, context } = await open(b, a);
  await snapshotUnfocused(page);
  await top(page);
  await page.keyboard.press('Tab');
  await page.screenshot({ path: resolve(SHOTS, 'focus-skip-link.png'), clip: { x: 0, y: 0, width: 420, height: 120 } });
  await tabUntil(page, toggleNamed(/^Month$/));
  await page.locator('.dates-head').screenshot({ path: resolve(SHOTS, 'focus-month-tab.png') });
  await tabUntil(page, named(/^Homework 1,/));
  await page.locator('.grid').screenshot({ path: resolve(SHOTS, 'focus-month-item-homework-1.png') });
  const pill = (await stop(page))!;
  await page.keyboard.press('Enter');
  await page.locator('.detail h1').waitFor();
  await land(page);
  await page.keyboard.press('Shift+Tab');
  const back = await stop(page);
  await page.screenshot({ path: resolve(SHOTS, 'focus-back-link-1280.png') });
  await top(page);
  await tabUntil(page, toggleNamed(/^List$/));
  await page.keyboard.press('Enter');
  await tabUntil(page, named(/^Homework 1/, 'list'));
  await page.locator('.list-pane').screenshot({ path: resolve(SHOTS, 'focus-list-row-homework-1.png') });
  await context.close();
  assert.ok(pill.indicator, `the focused month item's outline is "${pill.outline}": no visible indicator`);
  assert.ok(back && back.name === 'Back to dates' && back.indicator && !back.obscured, `Shift+Tab from the detail heading lands on ${back ? `"${back.name}" (indicator ${back.indicator}, ${back.obscured ?? 'on screen'})` : 'nothing'}; expected a visible "Back to dates"`);
});

test('TC-INT-06 the skip link, page titles, and where focus is when a screen first loads', async () => {
  const a = await standardState(ctx);
  const i = await ids(a);
  const { page, context } = await open(b, a);
  const problems: string[] = [];
  await top(page);
  await page.keyboard.press('Tab');
  const first = await stop(page);
  if (first?.name !== 'Skip to content') problems.push(`the first Tab stop on Dates is "${first?.name}"`);
  await page.keyboard.press('Enter');
  await land(page);
  if (!(await focusIs(page, 'main'))) problems.push(`Enter on the skip link leaves focus on ${await where(page)}`);
  rec('skip link: after Enter, the next Tab lands on', await whereThenTab(page));
  if ((await stop(page))?.pane !== 'list') problems.push(`after the skip link, Tab lands on ${await where(page)}, which is not in the content`);

  // Titles, moving between screens with the keyboard.
  const titles: Record<string, string> = {};
  for (const [name, rail, want] of [['To review', /^To review/, 'To review - Easel'], ['What changed', /^What changed/, 'What changed - Easel'], ['course', /^TEST 101/, 'TEST 101 - Easel'], ['Settings', /^Settings/, 'Settings - Easel'], ['Help', /^Help$/, 'Help - Easel'], ['Dates', /^Dates$/, 'Dates - Easel']] as const) {
    await top(page);
    await tabUntil(page, named(rail, 'rail'), { max: 20 });
    await page.keyboard.press('Enter');
    await settle(page);
    await land(page);
    titles[name] = await page.title();
    if (titles[name] !== want) problems.push(`${name}: document.title is "${titles[name]}", expected "${want}"`);
    // Help moves focus to its own section; every other screen to <main>.
    const ok = name === 'Help' ? await page.evaluate(() => Boolean(document.activeElement?.closest('main'))) : await focusIs(page, 'main');
    if (!ok) problems.push(`${name}: after choosing it in the rail, focus is on ${await where(page)}, not in <main>`);
  }
  await go(page, `#/dates/${i.ev.midterm}`);
  await land(page);
  titles['a date'] = await page.title();
  if (!/^Midterm.* - Easel$/.test(titles['a date'])) problems.push(`a date's detail: document.title is "${titles['a date']}"`);
  await go(page, `#/course/${i.course}/${i.src['page:Course Policies']}`);
  await land(page);
  titles['an item'] = await page.title();
  if (titles['an item'] !== 'Course Policies - Easel') problems.push(`an item's detail: document.title is "${titles['an item']}"`);
  await go(page, `#/course/${i.course}`);
  await land(page);
  titles['course after closing the item'] = await page.title();
  if (titles['course after closing the item'] !== 'TEST 101 - Easel') problems.push(`after closing an item the title stays "${titles['course after closing the item']}"`);
  await context.close();

  // First load of a deep link: focus should not have been moved (the skip link must still be the first stop).
  for (const [name, hash] of [['a course address', `#/course/${i.course}`], ['Settings address', '#/settings'], ['Dates', '']] as const) {
    const fresh = await open(b, a, { hash });
    await land(fresh.page);
    const at = await where(fresh.page);
    await fresh.page.keyboard.press('Tab');
    const firstTab = await stop(fresh.page);
    titles[`fresh load of ${name}`] = `${await fresh.page.title()}; focus ${at}; first Tab: "${firstTab?.name}"`;
    if (firstTab?.name !== 'Skip to content') problems.push(`fresh load of ${name}: focus starts on ${at}, so the first Tab lands on "${firstTab?.name}" and passes over the skip link and the navigation`);
    await fresh.context.close();
  }
  // The sign-in screen and signed-out Help.
  const out = await open(b, null);
  await out.page.getByRole('button', { name: /sign in/i }).waitFor();
  titles['sign-in'] = await out.page.title();
  if (!/sign/i.test(titles['sign-in'])) problems.push(`the sign-in screen's document.title is "${titles['sign-in']}"`);
  await out.context.close();
  rec('page titles and first focus', titles);
  assert.deepEqual(problems, []);
});

test('TC-INT-06 step 2 [stand-in] confirm EV-7 from To review with the keyboard', async () => {
  const a = await standardState(ctx);
  const { page, context } = await open(b, a);
  const problems: string[] = [];
  await top(page);
  assert.ok((await tabUntil(page, named(/^To review/, 'rail'), { max: 20 })) > 0);
  await page.keyboard.press('Enter');
  await page.getByRole('heading', { name: 'To review' }).waitFor();
  await land(page);
  rec('To review: focus after opening it from the rail', await where(page));
  await watchLive(page);
  const presses = await tabUntil(page, named(/^Confirm Final project presentations$/, 'list'), { max: 30 });
  assert.ok(presses > 0, 'a button named "Confirm Final project presentations" can be reached');
  rec('To review: accessible names of the row buttons', await accName(page, '.row-actions button'));
  await page.keyboard.press('Enter');
  await page.getByText('Nothing to review.').waitFor();
  await land(page);
  assert.equal(one(await a.events(), EV.final).user_status, 'confirmed', 'EV-7 is confirmed');
  if (!(await focusIs(page, 'main h1'))) problems.push(`after "Confirm" focus is on ${await where(page)}, not the To review heading`);
  const heard = await said(page);
  rec('To review: after "Confirm"', { focus: await whereThenTab(page), heard });
  if (heard.length !== 1 || heard[0] !== 'Confirmed Final project presentations. It is now on your calendar.') problems.push(`live region after Confirm: ${JSON.stringify(heard)}`);
  await context.close();
  assert.deepEqual(problems, []);
});

test('TC-INT-06 [stand-in] To review with two dates: "Not a real date" on the first keeps the user oriented', async () => {
  const a = await standardState(ctx);
  // A second date to review: an announcement that contradicts Canvas about Homework 1.
  const { postAnnouncement } = await import('../helpers.ts');
  await postAnnouncement(ctx, a, 'Homework note', `Homework 1 is due ${ctx.plain(6)}.`, [{ title: 'Homework 1', date: ctx.date(6) }]);
  const { page, context } = await open(b, a, { hash: '#/review' });
  const problems: string[] = [];
  await watchLive(page);
  await top(page);
  assert.ok((await tabUntil(page, named(/^Not a real date: Homework 1$/, 'list'), { max: 40 })) > 0, '"Not a real date: Homework 1" can be reached');
  await page.keyboard.press('Enter');
  // The removed date stays in its place with "Undo", which takes focus, so a slip is one key press from being put right (issue 46).
  await page.locator('.event-row [data-undo]').waitFor();
  await land(page);
  const heard = await said(page);
  if (heard.join('|') !== 'Removed Homework 1. Undo is available.') problems.push(`live region after "Not a real date": ${JSON.stringify(heard)}`);
  if (!(await focusIs(page, '.event-row [data-undo]'))) problems.push(`focus after "Not a real date" is on ${await where(page)}, not on "Undo"`);
  const undo = await stop(page);
  if (undo?.name !== 'Undo removing Homework 1') problems.push(`the button in focus is named "${undo?.name}", not "Undo removing Homework 1"`);
  await page.keyboard.press('Tab');
  const next = await stop(page);
  rec('To review, two dates: after removing the first, the next Tab lands on', next ? `${next.pane}: "${next.name}"` : 'nothing');
  if (!next || next.pane !== 'list' || !/Final project/.test(next.name)) problems.push(`after removing the first date, Tab lands on ${next ? `"${next.name}"` : 'nothing'}, not the remaining date`);
  await context.close();
  assert.deepEqual(problems, []);
});

test('TC-INT-06 step 3 [stand-in] open EV-5 from the month, edit its date and save, with the keyboard', async () => {
  const a = await standardState(ctx);
  const { page, context } = await open(b, a);
  const notes: Record<string, unknown> = {};
  const problems: string[] = [];
  await top(page);
  notes['Tab presses from the top of Dates to Homework 5 in the month'] = await tabUntil(page, named(/^Homework 5,/, 'list'));
  await page.keyboard.press('Enter');
  await page.locator('.detail-pane h1').waitFor();
  await land(page);
  if (!(await focusIs(page, '.detail h1'))) problems.push(`after opening a date focus is on ${await where(page)}, not the detail heading`);
  notes['focus after opening the date'] = await where(page);
  const toEdit = await tabUntil(page, named(/^Edit$/, 'detail'), { max: 20 });
  notes['Tab presses from the detail heading to "Edit"'] = toEdit;
  assert.ok(toEdit > 0, '"Edit" can be reached');
  await watchLive(page);
  await page.keyboard.press('Enter');
  await page.locator('form.edit').waitFor();
  await land(page);
  notes['focus after pressing "Edit"'] = await where(page);
  if ((await stop(page))?.name !== 'Title') problems.push(`after "Edit" focus is on ${await where(page)}, not the Title field`);
  // Escape closes, and focus stays in the pane.
  await page.keyboard.press('Escape');
  await land(page);
  if (await page.locator('form.edit').count()) problems.push('Escape does not close the edit form');
  else if (!(await focusIs(page, '.detail h1'))) problems.push(`after Escape focus is on ${await where(page)}, not the detail heading`);
  notes['focus after Escape'] = await where(page);
  if (!(await page.locator('form.edit').count())) {
    assert.ok((await tabUntil(page, named(/^Edit$/, 'detail'), { max: 20 })) > 0);
    await page.keyboard.press('Enter');
    await page.locator('form.edit').waitFor();
    await land(page);
  }
  if ((await stop(page))?.name !== 'Title') assert.ok((await tabUntil(page, named(/^Title$/, 'detail'), { max: 60 })) > 0, 'the Title field can be reached');
  assert.ok((await tabUntil(page, (s) => s.tag === 'input[date]', { max: 3 })) > 0, 'the Date field follows');
  const [y, m, d] = ctx.date(11).split('-');
  await page.keyboard.type(`${m}${d}${y}`);
  assert.equal(await page.locator('form.edit input[type=date]').inputValue(), ctx.date(11), 'the date can be typed');
  assert.ok((await tabUntil(page, named(/^Save changes$/), { max: 12 })) > 0, '"Save changes" can be reached');
  await said(page);
  await page.keyboard.press('Enter');
  await page.locator('form.edit').waitFor({ state: 'detached' });
  await land(page);
  assert.equal(one(await a.events(), EV.hw5).date, ctx.date(11), 'the edit is saved');
  const heard = await said(page);
  if (heard.join('|') !== 'Changes saved.') problems.push(`live region after Save: ${JSON.stringify(heard)}`);
  if (!(await focusIs(page, '.detail h1'))) problems.push(`after "Save changes" focus is on ${await where(page)}, not the detail heading`);
  notes['after "Save changes"'] = { focus: await where(page), heard };

  // Going back to the month from the open date: how far is it, and where does the user land?
  await page.keyboard.press('Shift+Tab');
  const back = await stop(page);
  notes['Shift+Tab from the detail heading lands on'] = back ? `"${back.name}" (${back.obscured ?? 'on screen'})` : 'nothing';
  await page.keyboard.press('Enter');
  await land(page);
  notes['after "Back to dates": focus'] = await where(page);
  notes['after "Back to dates": is the detail pane closed'] = (await page.locator('.detail h1').count()) === 0;
  const backOn = await stop(page);
  if (!backOn || backOn.pane !== 'list' || !/^Homework 5/.test(backOn.name)) problems.push(`after "Back to dates" focus is on ${await where(page)}, not the Homework 5 item it was opened from`);
  else if (!backOn.indicator) problems.push('after "Back to dates" the item has focus but shows no focus indicator (focus was set by script)');
  // Without closing: from the detail heading back to the item it belongs to.
  await page.keyboard.press('Enter');
  await page.locator('.detail-pane h1').waitFor();
  await land(page);
  let backwards = 0;
  for (; backwards < 80; backwards++) {
    await page.keyboard.press('Shift+Tab');
    const s = await stop(page);
    if (s && s.pane === 'list' && /^Homework 5/.test(s.name)) break;
  }
  notes['with the date open: Shift+Tab presses from the detail heading back to its item in the month'] = backwards + 1;
  rec('edit a date', notes);
  await context.close();
  assert.deepEqual(problems, []);
});

test('TC-INT-06 [stand-in] reject, undo and confirm a date from its detail pane with the keyboard', async () => {
  const a = await standardState(ctx);
  const i = await ids(a);
  const { page, context } = await open(b, a, { hash: `#/dates/${i.ev.final}` });
  await land(page);
  const notes: Record<string, unknown> = {};
  const problems: string[] = [];
  const status = async () => one(await a.events(), EV.final).user_status;
  const detail = page.locator('.detail');
  await watchLive(page);
  const act = async (button: RegExp, key: string, expectStatus: string | null, expectSaid: string, shown: RegExp) => {
    if (!(await focusIs(page, '.detail h1'))) await top(page);
    assert.ok((await tabUntil(page, named(button, 'detail'), { max: 60 })) > 0, `${button} can be reached`);
    await page.keyboard.press(key);
    await detail.getByText(shown).waitFor();
    await land(page);
    assert.equal(await status(), expectStatus);
    const heard = await said(page);
    notes[String(button)] = { focus: await where(page), heard };
    if (heard.join('|') !== expectSaid) problems.push(`${button}: live region said ${JSON.stringify(heard)}, expected exactly ["${expectSaid}"]`);
    if (!(await focusIs(page, '.detail h1'))) problems.push(`${button}: focus is on ${await where(page)}, not the detail heading`);
  };
  await act(/^Confirm this date$/, 'Enter', 'confirmed', 'Confirmed. This date is on your calendar.', /^On your calendar\./);
  await act(/^Undo my decision$/, 'Space', null, 'Your decision was undone.', /^Not on your calendar until you confirm it\./);
  await act(/^Not a real date$/, 'Enter', 'rejected', 'Removed. This date is not on your calendar.', /^You removed this\./);
  // The same message twice in a row must still be spoken: undo, reject again.
  await act(/^Undo my decision$/, 'Enter', null, 'Your decision was undone.', /^Not on your calendar until you confirm it\./);
  rec('confirm, undo, reject in the detail pane', notes);
  await context.close();
  assert.deepEqual(problems, []);
});

test('TC-INT-06 step 4 [stand-in] Month, List, Earlier, Later, Today answer Enter and Space; the markup says what they are', async () => {
  const a = await standardState(ctx);
  const { page, context } = await open(b, a);
  const heading = () => page.locator('.month-nav h2').innerText();
  const start = await heading();
  const pressed = (name: string) => page.getByRole('button', { name, exact: true }).getAttribute('aria-pressed');
  await top(page);
  await tabUntil(page, toggleNamed(/^List$/));
  await page.keyboard.press('Enter');
  assert.equal(await pressed('List'), 'true', 'List answers Enter');
  assert.equal((await stop(page))?.name, 'List', 'focus stays on List');
  await page.keyboard.press('Shift+Tab');
  await page.keyboard.press('Space');
  assert.equal(await pressed('Month'), 'true', 'Month answers Space');
  assert.equal(await pressed('List'), 'false');
  await tabUntil(page, named(/^Later$/));
  await page.keyboard.press('Enter');
  assert.notEqual(await heading(), start, 'Later answers Enter');
  assert.equal((await stop(page))?.name, 'Later', 'focus stays on Later');
  await page.keyboard.press('Space');
  await tabUntil(page, named(/^Earlier$/), { back: true });
  await page.keyboard.press('Space');
  await tabUntil(page, named(/^Today$/));
  await page.keyboard.press('Enter');
  assert.equal(await heading(), start, 'Earlier answers Space and Today answers Enter');

  const problems: string[] = [];
  const markup = await page.evaluate(() => ({
    ariaRoles: [...new Set([...document.querySelectorAll('.list-pane [role]')].map((e) => e.getAttribute('role')))],
    viewGroup: document.querySelector('.seg')?.getAttribute('role') + ' "' + document.querySelector('.seg')?.getAttribute('aria-label') + '"',
    monthHeadingLive: document.querySelector('.month-nav h2')?.getAttribute('aria-live'),
    monthSectionLabel: document.querySelector('section.month')?.getAttribute('aria-label'),
    today: document.querySelector('.day-cell.today')?.getAttribute('aria-current'),
    todayText: document.querySelector('.day-cell.today .day-num')?.textContent,
    weekdaysHidden: document.querySelector('.weekdays')?.getAttribute('aria-hidden'),
    daysWithFullDate: [...document.querySelectorAll('.day-cell')].filter((c) => /^\w+day, \w+ \d+/.test(c.querySelector('.sr-only')?.textContent ?? '')).length,
    days: document.querySelectorAll('.day-cell').length,
    labelledButtons: [...document.querySelectorAll('.month-nav button[aria-label]')].length,
  }));
  if (markup.ariaRoles.some((r) => ['grid', 'row', 'gridcell', 'columnheader', 'tablist', 'tab'].includes(r!))) problems.push(`grid or tab roles are still in the Dates markup: ${markup.ariaRoles.join(', ')}`);
  if (markup.viewGroup !== 'group "View"') problems.push(`Month/List container is ${markup.viewGroup}`);
  if (markup.monthHeadingLive !== 'polite') problems.push('the month heading is not aria-live="polite"');
  if (markup.today !== 'date') problems.push('today has no aria-current="date"');
  if (markup.daysWithFullDate !== markup.days) problems.push(`${markup.days - markup.daysWithFullDate} of ${markup.days} days have no full date for a screen reader`);
  if (markup.labelledButtons) problems.push('Earlier/Later still carry an aria-label');
  rec('Dates markup', { ...markup, namesOfMonthButtons: await accName(page, '.month-nav button'), namesOfMonthItems: await accName(page, 'a.pill') });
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
  await land(page);
  assert.equal((await a.course()).enabled, false, 'Space switches the course off');
  const afterOff = await where(page);
  rec('settings: focus after switching a course off', afterOff);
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
  assert.match(afterOff, /input\[checkbox\]/, `switching a course off with Space moved focus off the checkbox to ${afterOff}`);
});

test('TC-INT-06 [stand-in] course screen: kind filters, search, open an item, come back', async () => {
  const a = await standardState(ctx);
  const { page, context } = await open(b, a);
  const notes: Record<string, unknown> = {};
  const problems: string[] = [];
  await top(page);
  await tabUntil(page, named(/^TEST 101/, 'rail'), { max: 20 });
  await page.keyboard.press('Enter');
  await page.getByRole('group', { name: 'Kind of item' }).waitFor();
  await land(page);
  notes['focus after opening the course from the rail'] = await where(page);
  if (!(await focusIs(page, 'main'))) problems.push(`after opening the course focus is on ${await where(page)}, not <main>`);
  await tabUntil(page, toggleNamed(/^Files/), { max: 20 });
  await page.keyboard.press('Space');
  assert.equal(await page.getByRole('button', { name: /^Files/ }).getAttribute('aria-pressed'), 'true', 'a kind filter answers Space');
  notes['kind filters: role and pressed states'] = await page.evaluate(() => ({ group: document.querySelector('.kinds')?.getAttribute('role'), pressed: [...document.querySelectorAll('.kinds button')].map((x) => x.getAttribute('aria-pressed')).join(',') }));
  await watchLive(page);
  await tabUntil(page, (s) => s.tag === 'input[search]', { max: 20 });
  await page.keyboard.type('quiz');
  await page.waitForTimeout(900);
  assert.equal(await page.locator('.list-pane ul.rows a').count(), 1, 'typing filters');
  const heard = await said(page);
  notes['search "quiz": live region'] = heard;
  if (heard.join('|') !== '1 item in TEST 101.') problems.push(`typing "quiz" announced ${JSON.stringify(heard)}, expected one "1 item in TEST 101."`);
  if ((await stop(page))?.tag !== 'input[search]') problems.push(`typing in the search box moved focus to ${await where(page)}`);
  await page.keyboard.press('Tab');
  assert.match((await stop(page))?.name ?? '', /^Quiz 1/, 'the hit follows the search box');
  await page.keyboard.press('Enter');
  await page.locator('.detail-pane h1').waitFor();
  await land(page);
  notes['focus after opening an item'] = await where(page);
  if (!(await focusIs(page, '.detail h1'))) problems.push(`after opening an item focus is on ${await where(page)}, not its heading`);
  notes['title with the item open'] = await page.title();
  // Back to the list.
  await page.keyboard.press('Shift+Tab');
  const back = await stop(page);
  notes['Shift+Tab from the item heading'] = back ? `"${back.name}" (${back.obscured ?? 'on screen'}, indicator ${back.indicator})` : 'nothing';
  if (back?.name !== 'Back to list') problems.push(`Shift+Tab from an item's heading lands on "${back?.name}", not "Back to list"`);
  await page.keyboard.press('Enter');
  await land(page);
  const backRow = await stop(page);
  if (!backRow || backRow.pane !== 'list' || !/^Quiz 1/.test(backRow.name)) problems.push(`after "Back to list" focus is on ${await where(page)}, not the Quiz 1 row it was opened from`);
  notes['after "Back to list": focus, then Tab'] = await whereThenTab(page);
  notes['after "Back to list": search text kept'] = await page.getByRole('searchbox').inputValue();
  rec('course screen', notes);
  await context.close();
  assert.deepEqual(problems, []);
});

test('TC-INT-06 a PDF item and a Canvas-HTML item: the frames show focus, and Tab gets past them', async () => {
  const a = await connectedState(ctx);
  const course = (await a.course()).id;
  const src = Object.fromEntries((await a.sources()).map((s: any) => [`${s.kind}:${s.title}`, s.id]));
  const { page, context } = await open(b, a, { hash: `#/course/${course}/${src['file:Project Guidelines.pdf']}` });
  await page.locator('iframe.pdf').waitFor();
  await page.waitForTimeout(1500);
  await snapshotUnfocused(page);
  const trail: string[] = [];
  let reached = false;
  let frame: Stop | null = null;
  for (let n = 0; n < 60 && !reached; n++) {
    await page.keyboard.press('Tab');
    const s = await stop(page);
    if (s?.tag === 'iframe' && !frame) frame = s;
    trail.push(s ? `${s.tag} "${s.name}"` : 'body');
    reached = Boolean(s && s.tag === 'a' && /^(Homework 1|Week 1)$/.test(s.name));
  }
  if (frame) await page.screenshot({ path: resolve(SHOTS, 'focus-pdf-frame.png') });
  rec('PDF item: Tab from the heading', { reached, presses: trail.length, frameIndicator: frame?.indicator, frameOutline: frame?.outline });
  // The Canvas HTML frame on an assignment.
  await go(page, `#/course/${course}/${src['assignment:Homework 1']}`);
  await page.locator('iframe.html-frame').waitFor();
  await land(page);
  await snapshotUnfocused(page);
  await tabUntil(page, (s) => s.tag === 'iframe', { max: 10 });
  const html = await stop(page);
  rec('Canvas HTML frame: focus', html);
  await context.close();
  assert.ok(reached, `60 Tab presses never reached the "Linked from" links below the PDF: ${[...new Set(trail)].join(' -> ')}`);
  assert.ok(frame?.indicator, `the PDF frame takes focus with outline "${frame?.outline}": no visible indicator`);
  assert.ok(html?.tag === 'iframe' && html.indicator, `the "Content from Canvas" frame takes focus with outline "${html?.outline}": no visible indicator`);
});

test('TC-INT-06 the calendar link: Copy and Replace with the keyboard, each announced once', async () => {
  const a = await connectedState(ctx);
  const old = await a.feedUrl();
  const { page, context } = await open(b, a, { clipboard: true });
  await page.locator('section.feed').waitFor();
  page.on('dialog', (d) => void d.accept());
  await watchLive(page);
  await top(page);
  assert.ok((await tabUntil(page, named(/^Copy link$/))) > 0);
  await page.keyboard.press('Enter');
  await page.getByRole('button', { name: 'Copied' }).waitFor({ timeout: 1000 });
  assert.equal(await page.evaluate(() => navigator.clipboard.readText()), old);
  assert.deepEqual(await said(page), ['Calendar link copied.']);
  // A second copy straight away must be spoken again.
  await page.keyboard.press('Enter');
  await page.waitForTimeout(200);
  assert.deepEqual(await said(page), ['Calendar link copied.'], 'a repeat is announced again');
  rec('calendar link: focus after "Copy link"', await where(page));
  assert.ok((await tabUntil(page, named(/^Replace link$/))) > 0);
  await page.keyboard.press('Space');
  await page.waitForFunction((o) => (document.querySelector('section.feed input') as HTMLInputElement).value !== o, old);
  await land(page);
  assert.notEqual(await a.feedUrl(), old, 'the link was replaced');
  assert.deepEqual(await said(page), ['Calendar link replaced. The old link no longer works.']);
  assert.equal((await stop(page))?.name, 'Replace link', 'focus stays on "Replace link"');
  await context.close();
});

test('TC-INT-06 [stand-in] focus is not taken from the user when a check of Canvas finishes with a detail open', async () => {
  const a = await standardState(ctx);
  const i = await ids(a);
  const { page, context } = await open(b, a, { hash: `#/dates/${i.ev.midterm}` });
  await page.locator('.detail h1').waitFor();
  await land(page);
  await top(page);
  assert.ok((await tabUntil(page, named(/^Check Canvas now$/, 'rail'), { max: 20 })) > 0);
  await page.keyboard.press('Enter');
  // Keep working while it runs: move to the next control in the rail.
  await page.keyboard.press('Tab');
  const during = await where(page);
  await a.waitSync();
  await page.waitForTimeout(3000); // the page polls every 2 s, then reloads its data
  await settle(page);
  const after = await where(page);
  rec('check of Canvas finishing with a date open', { focusWhileChecking: during, focusAfterItFinished: after });
  // Same with an item open on a course screen.
  await go(page, `#/course/${i.course}/${i.src['page:Course Policies']}`);
  await page.locator('.detail h1').waitFor();
  await land(page);
  await top(page);
  await tabUntil(page, named(/^Check Canvas now$/, 'rail'), { max: 20 });
  await page.keyboard.press('Enter');
  await page.keyboard.press('Tab');
  const during2 = await where(page);
  await a.waitSync();
  await page.waitForTimeout(3000);
  await settle(page);
  const after2 = await where(page);
  rec('check of Canvas finishing with an item open', { focusWhileChecking: during2, focusAfterItFinished: after2 });
  await context.close();
  assert.deepEqual([after, after2], [during, during2], 'when the check finished, focus was moved away from the control the user was on');
});

test('TC-INT-06 [stand-in] at 360 px: opening a date and going back keep the keyboard user oriented', async () => {
  const a = await standardState(ctx);
  const { page, context } = await open(b, a, { width: 360, height: 800 });
  const notes: Record<string, unknown> = {};
  const problems: string[] = [];
  notes['Month/List offered'] = await page.locator('.seg').isVisible();
  await top(page);
  assert.ok((await tabUntil(page, named(/^Homework 1/, 'list'))) > 0);
  await page.keyboard.press('Enter');
  await page.locator('.detail-pane h1').waitFor();
  await land(page);
  if (!(await focusIs(page, '.detail h1'))) problems.push(`after opening a date at 360 focus is on ${await where(page)}`);
  notes['focus after opening a date'] = await where(page);
  notes['detail heading in the window without scrolling by hand'] = await page.evaluate(() => {
    const r = document.querySelector('.detail-pane h1')!.getBoundingClientRect();
    return r.top >= 0 && r.bottom <= innerHeight;
  });
  await page.keyboard.press('Shift+Tab');
  const back = await stop(page);
  if (back?.name !== 'Back to dates') problems.push(`Shift+Tab from the heading lands on "${back?.name}"`);
  await page.keyboard.press('Enter');
  await page.locator('.event-row').first().waitFor();
  await land(page);
  const backOn = await stop(page);
  if (!backOn || backOn.pane !== 'list' || !/^Homework 1/.test(backOn.name)) problems.push(`after "Back to dates" at 360 focus is on ${await where(page)}, not the Homework 1 row`);
  notes['after "Back to dates": the row is in the window'] = await page.evaluate(() => { const r = document.activeElement!.getBoundingClientRect(); return r.top >= 0 && r.bottom <= innerHeight; });
  if (!notes['after "Back to dates": the row is in the window']) problems.push('after "Back to dates" at 360 the focused row is outside the window');
  notes['after "Back to dates"'] = { focus: await where(page), scrollY: await page.evaluate(() => Math.round(scrollY)) };
  notes['after "Back to dates": next Tab'] = await whereThenTab(page);
  // From To review the link is named for where it goes.
  await go(page, '#/review');
  await land(page);
  await top(page);
  await tabUntil(page, named(/^Final project/, 'list'), { max: 30 });
  await page.keyboard.press('Enter');
  await page.locator('.detail-pane h1').waitFor();
  await land(page);
  notes['back link on a date opened from To review'] = await page.locator('.detail .back').innerText();
  if (notes['back link on a date opened from To review'] !== 'Back to To review') problems.push(`the back link from To review reads "${notes['back link on a date opened from To review']}"`);
  rec('narrow layout', notes);
  await context.close();
  assert.deepEqual(problems, []);
});

test('TC-INT-10 the walkthrough card with the keyboard', async (t) => {
  const a = await connectedState(ctx);
  const { page, context } = await open(b, a, { intro: 'keep' });
  const card = page.locator('[data-intro]');
  if (!(await card.count())) {
    await context.close();
    return t.skip('no [data-intro] card');
  }
  const notes: Record<string, unknown> = {};
  notes['focus when the card appears'] = await where(page);
  notes['card role / label / live'] = await card.first().evaluate((el) => ({ tag: el.tagName, role: el.getAttribute('role'), label: el.getAttribute('aria-label') ?? el.getAttribute('aria-labelledby'), live: el.querySelector('[aria-live]')?.getAttribute('aria-live') ?? null }));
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
    await land(page);
    trail.push(`Enter on "${pressed}" -> focus ${await where(page)}`);
  }
  const onMain = await focusIs(page, 'main');
  notes['focus after "Done", and the next Tab'] = await whereThenTab(page);
  notes['walking the card with Enter'] = trail;
  notes['card gone after Done'] = (await card.count()) === 0;
  rec('walkthrough', notes);
  await context.close();
  assert.equal(notes['card gone after Done'], true, 'the card can be finished with the keyboard');
  assert.ok(onMain, `after "Done" focus is on ${String(notes['focus after "Done", and the next Tab'])}, not <main>`);
});

test('TC-INT-06 a new account: focus when the app first shows Settings', async () => {
  await reset(ctx);
  const user = await signIn(STUDENT_B);
  const { page, context } = await open(b, user);
  await page.getByRole('heading', { name: 'Settings' }).waitFor();
  await land(page);
  const at = await where(page);
  await page.keyboard.press('Tab');
  const first = await stop(page);
  rec('new account, first load', { title: await page.title(), focus: at, firstTab: first?.name });
  await context.close();
  assert.equal(first?.name, 'Skip to content', `on first load focus is already on ${at}, so the first Tab lands on "${first?.name}" and passes over the skip link and the navigation`);
});

// ---- Round 3

test('TC-INT-06 [stand-in] 961 to 1179 px: an open date replaces the calendar; focus on open and on close; the skip link with a date open', async () => {
  const a = await standardState(ctx);
  const problems: string[] = [];
  const notes: Record<string, unknown> = {};
  for (const width of [1024, 1179, 1180, 360]) {
    const { page, context } = await open(b, a, { width, height: 800 });
    const n: Record<string, unknown> = {};
    await top(page);
    assert.ok((await tabUntil(page, named(/^Homework 5/, 'list'), { max: 60 })) > 0, `${width}: Homework 5 can be reached`);
    await page.keyboard.press('Enter');
    await page.locator('.detail h1').waitFor();
    await land(page);
    n['list pane shown beside the date'] = await page.locator('main').isVisible();
    n['focus after opening'] = await where(page);
    if (!(await focusIs(page, '.detail h1'))) problems.push(`${width}: after opening, focus is on ${await where(page)}`);
    const back = page.locator('.detail .back');
    n['"Back to dates" on screen before it has focus'] = await back.evaluate((el) => el.getBoundingClientRect().left >= 0);
    if (width < 1180 && !n['"Back to dates" on screen before it has focus']) problems.push(`${width}: the list is hidden but "Back to dates" is off-screen until focused`);
    // The skip link, with a date open.
    await top(page);
    await page.keyboard.press('Tab');
    const first = await stop(page);
    await page.keyboard.press('Enter');
    await land(page);
    const afterSkip = await stop(page);
    n['skip link with a date open: focus after Enter'] = await where(page);
    n['<main> on the page while the date is open'] = await page.evaluate(() => { const m = document.querySelector('main'); return m ? getComputedStyle(m).display : 'absent'; });
    if (first?.name === 'Skip to content' && afterSkip?.name === 'Skip to content') problems.push(`${width}: with a date open, "Skip to content" does nothing (its target <main> is display: ${n['<main> on the page while the date is open']}); focus stays on the link`);
    // Close with the Back link.
    await page.evaluate(() => (document.querySelector('.detail h1') as HTMLElement).focus());
    await page.keyboard.press('Shift+Tab');
    const onBack = await stop(page);
    if (onBack?.name !== 'Back to dates') problems.push(`${width}: Shift+Tab from the heading lands on "${onBack?.name}"`);
    await page.keyboard.press('Enter');
    await land(page);
    const after = await stop(page);
    n['focus after "Back to dates"'] = after ? `${after.pane}: ${after.tag} "${after.name.slice(0, 30)}" indicator=${after.indicator} ${after.obscured ?? 'on screen'}` : 'nothing';
    if (!after || after.pane !== 'list' || !/^Homework 5/.test(after.name)) problems.push(`${width}: after "Back to dates" focus is on ${await where(page)}, not Homework 5`);
    else if (!after.indicator || after.obscured) problems.push(`${width}: after "Back to dates" Homework 5 has focus but ${after.indicator ? after.obscured : 'shows no focus indicator'}`);
    // Open it again: it must take focus again.
    await page.keyboard.press('Enter');
    await page.locator('.detail h1').waitFor();
    await land(page);
    if (!(await focusIs(page, '.detail h1'))) problems.push(`${width}: opening the same date a second time leaves focus on ${await where(page)}`);
    // Close by choosing "Dates" in the rail.
    await top(page);
    await tabUntil(page, named(/^Dates$/, 'rail'), { max: 10 });
    await page.keyboard.press('Enter');
    await land(page);
    n['focus after closing with "Dates" in the rail'] = await where(page);
    notes[width] = n;
    await context.close();
  }
  rec('open and close a date by width', notes);
  assert.deepEqual(problems, []);
});

test('TC-INT-06 [stand-in] the same item reached by another address still takes focus; a removed date falls back to <main>', async () => {
  const a = await standardState(ctx);
  const i = await ids(a);
  const problems: string[] = [];
  const { page, context } = await open(b, a, { hash: '#/review' });
  await top(page);
  await tabUntil(page, named(/^Final project/, 'list'), { max: 30 });
  await page.keyboard.press('Enter');
  await page.locator('.detail h1').waitFor();
  await land(page);
  // The same date, now through Dates (address changes from #/review/id to #/dates/id).
  await go(page, `#/dates/${i.ev.final}`);
  await page.locator('.detail h1').waitFor();
  await land(page);
  const second = await where(page);
  if (!(await focusIs(page, '.detail h1'))) problems.push(`going from #/review/<id> to #/dates/<id> (same date) leaves focus on ${second}, not the detail heading`);
  // Reject it from the Dates detail: it leaves the Dates list. Then Back: nothing to return to.
  await tabUntil(page, named(/^Not a real date$/, 'detail'), { max: 20 });
  await page.keyboard.press('Enter');
  await page.locator('.detail').getByText(/^You removed this\./).waitFor();
  await land(page);
  await page.keyboard.press('Shift+Tab');
  await page.keyboard.press('Enter');
  await land(page);
  const after = await where(page);
  rec('fallbacks', { sameDateByAnotherAddress: second, afterBackFromARemovedDate: after });
  if (!(await focusIs(page, 'main'))) problems.push(`after "Back to dates" from a date that is no longer listed, focus is on ${after}, not <main>`);
  await context.close();
  assert.deepEqual(problems, []);
});

test('TC-INT-06 the frame focus outline appears when focus enters a frame and goes when it leaves', async () => {
  const a = await connectedState(ctx);
  const course = (await a.course()).id;
  const src = Object.fromEntries((await a.sources()).map((s: any) => [`${s.kind}:${s.title}`, s.id]));
  const problems: string[] = [];
  const notes: Record<string, unknown> = {};
  const { page, context } = await open(b, a, { hash: `#/course/${course}/${src['assignment:Homework 1']}` });
  const frameState = (sel: string) => page.locator(sel).evaluate((el) => ({ cls: el.classList.contains('frame-focused'), outline: getComputedStyle(el).outlineStyle + ' ' + getComputedStyle(el).outlineWidth, active: document.activeElement === el }));
  await page.locator('iframe.html-frame').waitFor();
  await land(page);
  await tabUntil(page, (s) => s.tag === 'iframe', { max: 10 });
  await page.waitForTimeout(150);
  const inHtml = await frameState('iframe.html-frame');
  await page.screenshot({ path: resolve(SHOTS, 'focus-canvas-html-frame.png') });
  // Forwards out of the frame, with Tab (the frame holds a link, so it may take more than one).
  let outBy = 0;
  for (; outBy < 6 && (await frameState('iframe.html-frame')).active; outBy++) await page.keyboard.press('Tab');
  await page.waitForTimeout(150);
  const afterTabOut = await frameState('iframe.html-frame');
  const landedOn = await where(page);
  // In again backwards, out again backwards.
  for (let n = 0; n < 6 && !(await frameState('iframe.html-frame')).active; n++) await page.keyboard.press('Shift+Tab');
  await page.waitForTimeout(150);
  const inAgain = await frameState('iframe.html-frame');
  for (let n = 0; n < 6 && (await frameState('iframe.html-frame')).active; n++) await page.keyboard.press('Shift+Tab');
  await page.waitForTimeout(150);
  const afterShiftOut = await frameState('iframe.html-frame');
  notes['Canvas HTML frame'] = { inHtml, tabsToLeave: outBy, landedOn, afterTabOut, inAgain, afterShiftOut };
  if (!inHtml.active || !inHtml.cls || !/solid 2px/.test(inHtml.outline)) problems.push(`Canvas HTML frame with focus inside: ${JSON.stringify(inHtml)}`);
  if (afterTabOut.cls || afterTabOut.active) problems.push(`Canvas HTML frame after Tab out (focus on ${landedOn}): ${JSON.stringify(afterTabOut)}`);
  if (!inAgain.cls) problems.push(`Canvas HTML frame entered a second time (Shift+Tab): ${JSON.stringify(inAgain)}`);
  if (afterShiftOut.cls) problems.push(`Canvas HTML frame after Shift+Tab out: outline still on ${JSON.stringify(afterShiftOut)}`);

  // The PDF.
  await go(page, `#/course/${course}/${src['file:Project Guidelines.pdf']}`);
  await page.locator('iframe.pdf').waitFor();
  await page.waitForTimeout(1500);
  notes['PDF: link above the frame'] = await page.locator('.detail a[target=_blank]', { hasText: /^Open Project Guidelines\.pdf in a new tab$/ }).count();
  if (!notes['PDF: link above the frame']) problems.push('no "Open Project Guidelines.pdf in a new tab" link');
  await page.evaluate(() => (document.querySelector('.detail h1') as HTMLElement).focus());
  let presses = 0;
  let sawIn: unknown = null;
  let leftAfter = -1;
  for (; presses < 40; presses++) {
    await page.keyboard.press('Tab');
    await page.waitForTimeout(40);
    const st = await frameState('iframe.pdf');
    if (st.active && !sawIn) {
      sawIn = st;
      await page.screenshot({ path: resolve(SHOTS, 'focus-pdf-frame.png') });
    }
    if (sawIn && !st.active) {
      leftAfter = presses;
      break;
    }
  }
  await page.waitForTimeout(150);
  const pdfAfter = await frameState('iframe.pdf');
  notes['PDF frame'] = { sawIn, tabPressesUntilOut: leftAfter, landedOn: await where(page), after: pdfAfter };
  if (!sawIn || !(sawIn as any).cls) problems.push(`PDF frame with focus inside: ${JSON.stringify(sawIn)}`);
  if (leftAfter < 0) problems.push('40 Tab presses did not get out of the PDF frame');
  else if (pdfAfter.cls) problems.push(`PDF frame after focus left it (now on ${await where(page)}): the outline is still drawn ${JSON.stringify(pdfAfter)}`);
  // Leaving by going to another item while focus is in the frame.
  rec('frame focus', notes);
  await context.close();
  assert.deepEqual(problems, []);
});

test('TC-INT-06 the live region is emptied about 8 seconds after a message', async () => {
  const a = await connectedState(ctx);
  const { page, context } = await open(b, a, { clipboard: true });
  await page.locator('section.feed').waitFor();
  const region = page.locator('.app > [role=status][aria-live]');
  await page.getByRole('button', { name: 'Copy link' }).focus();
  await page.keyboard.press('Enter');
  await page.waitForTimeout(300);
  const at0 = (await region.textContent())?.trim();
  await page.waitForTimeout(6500);
  const at7 = (await region.textContent())?.trim();
  await page.waitForTimeout(2500);
  const at9 = (await region.textContent())?.replace(/\u00a0/g, '').trim();
  rec('live region over time', { at0, at7, at9 });
  await context.close();
  assert.deepEqual([at0, at7, at9], ['Calendar link copied.', 'Calendar link copied.', '']);
});
