// The screens and states the audit visits, shared by the accessibility and layout files.

import type { Page } from 'playwright-core';
import { settle } from './harness.ts';
import { checkWithStandIn, EV, one, type Browser as Api, type Ctx } from '../helpers.ts';

export type Ids = {
  course: number;
  ev: { hw1: number; hw2: number; hw3: number; hw4: number; hw5: number; midterm: number; final: number; quiz1: number; proposal: number; diagnostic: number };
  src: Record<string, number>; // by "kind:title"
  kinds: string[]; // tab labels present on the course screen
};

export async function ids(api: Api): Promise<Ids> {
  const events = await api.events();
  const course = await api.course();
  const sources = await api.sources();
  const ev = Object.fromEntries(Object.entries(EV).map(([k, re]) => [k, one(events, re).id])) as Ids['ev'];
  const LABEL: Record<string, string> = { assignment: 'Assignments', announcement: 'Announcements', file: 'Files', page: 'Pages', module: 'Modules', discussion: 'Discussions', syllabus: 'Syllabus', calendar_event: 'Calendar events' };
  return {
    course: course.id,
    ev,
    src: Object.fromEntries(sources.map((s: any) => [`${s.kind}:${s.title}`, s.id])),
    kinds: Object.keys(LABEL).filter((k) => course.counts[k]).map((k) => LABEL[k]),
  };
}

export type Screen = { name: string; hash: string; then?: (page: Page) => Promise<void>; main?: boolean };

/** Press one of the toggle buttons: Month / List on Dates, or a kind filter on a course screen. */
const toggle = (name: string | RegExp) => async (page: Page) => {
  await page.getByRole('button', { name }).first().click();
  await page.waitForTimeout(100);
};
const tab = toggle;
/** Month / List, where they are offered: below 680 px the group is hidden and Dates is always the list. */
const view = (name: RegExp) => async (page: Page) => {
  const button = page.locator('.seg button', { hasText: name });
  if ((await button.count()) && (await button.isVisible())) {
    await button.click();
    await page.waitForTimeout(100);
  }
};

/** Every screen of the standard state (section 6.1 of the test document). `main` marks the ones photographed. */
export function standardScreens(i: Ids): Screen[] {
  const item = (key: string) => `#/course/${i.course}/${i.src[key]}`;
  return [
    { name: 'dates-month', hash: '#/dates', then: view(/^Month$/), main: true }, // Dates opens in List at 600 px or less
    { name: 'dates-list', hash: '#/dates', then: view(/^List$/), main: true },
    { name: 'event-canvas-dated', hash: `#/dates/${i.ev.hw1}`, main: true },
    { name: 'month-with-date-open', hash: `#/dates/${i.ev.hw1}`, then: view(/^Month$/), main: true },
    { name: 'dates-month-next', hash: '#/dates', then: async (page) => { await view(/^Month$/)(page); const later = page.getByRole('button', { name: 'Later', exact: true }); if (await later.count()) await later.click(); await page.waitForTimeout(100); } },
    { name: 'event-unconfirmed', hash: `#/review/${i.ev.final}`, main: true },
    {
      name: 'event-edit-form',
      hash: `#/dates/${i.ev.hw5}`,
      then: async (page) => {
        await page.getByRole('button', { name: 'Edit', exact: true }).click();
        await page.waitForTimeout(100);
      },
      main: true,
    },
    { name: 'review', hash: '#/review', main: true },
    { name: 'changes-empty', hash: '#/changes', main: true },
    ...i.kinds.map((k, n) => ({ name: `course-${k.toLowerCase()}`, hash: `#/course/${i.course}`, then: tab(new RegExp(`^${k}`)), main: n === 0 })),
    {
      name: 'course-search',
      hash: `#/course/${i.course}`,
      then: async (page: Page) => {
        await page.getByRole('searchbox').fill('home');
        await page.waitForTimeout(100);
      },
    },
    { name: 'item-assignment', hash: item('assignment:Homework 1'), main: true },
    { name: 'item-announcement', hash: item('announcement:Quiz 1') },
    { name: 'item-page', hash: item('page:Course Policies') },
    { name: 'item-file-pdf', hash: item('file:Project Guidelines.pdf'), main: true },
    { name: 'item-file-image', hash: item('file:diagram.png') },
    { name: 'item-module', hash: item('module:Week 1'), main: true },
    { name: 'item-syllabus', hash: `#/course/${i.course}/${Object.entries(i.src).find(([k]) => k.startsWith('syllabus:'))?.[1]}` },
    { name: 'settings-connected', hash: '#/settings', main: true },
    { name: 'help', hash: '#/help', main: true },
  ];
}

/**
 * "The teacher" makes one change of each sort, and Easel reads them:
 *  - an announcement that contradicts Canvas about Homework 1 (sources disagree)
 *  - Homework 4's due date moves a day (bold, "Date changed")
 *  - Homework 2's description is edited (history with a word diff)
 *  - the Welcome announcement is deleted (shown as removed)
 *  - Quiz 1 is rejected by the student
 */
export async function teacherChanges(ctx: Ctx, api: Api) {
  ctx.mock.control({ op: 'add', kind: 'announcement', fields: { title: 'Homework note', message: `<p>Homework 1 is due ${ctx.plain(6)}.</p>` } });
  ctx.mock.control({ op: 'update', kind: 'assignment', id: 2004, fields: { due_at: ctx.at(-1, '23:59') } });
  ctx.mock.control({ op: 'update', kind: 'assignment', id: 2002, fields: { description: '<p>Problems 1 to 4, and problem 6.</p>' } });
  ctx.mock.control({ op: 'delete', kind: 'announcement', id: 3002 });
  await checkWithStandIn(ctx, api, { 'Homework note': [{ title: 'Homework 1', date: ctx.date(6) }] });
  // And the student removes one date, so the "Removed by you" state of the detail pane exists.
  await api.post(`/api/events/${one(await api.events(), EV.quiz1).id}`, { status: 'rejected' });
}

export function changedScreens(i: Ids): Screen[] {
  const item = (key: string) => `#/changes/${i.src[key]}`;
  return [
    { name: 'changes-listed', hash: '#/changes', main: true },
    { name: 'changes-item-edited', hash: item('assignment:Homework 2'), main: true },
    { name: 'changes-item-removed', hash: item('announcement:Welcome') },
    { name: 'dates-month-after-change', hash: '#/dates', then: view(/^Month$/), main: true },
    { name: 'dates-list-after-change', hash: '#/dates', then: view(/^List$/) },
    { name: 'review-with-conflict', hash: '#/review', main: true },
    { name: 'event-sources-disagree', hash: `#/review/${i.ev.hw1}`, main: true },
    { name: 'event-date-changed', hash: `#/dates/${i.ev.hw4}` },
    { name: 'event-removed-by-you', hash: `#/dates/${i.ev.quiz1}` },
  ];
}

/** Go to a screen in an open page. */
export async function show(page: Page, s: Screen) {
  await page.evaluate((h) => {
    if (location.hash === h) location.hash = '#/';
    location.hash = h;
  }, s.hash);
  await settle(page);
  if (s.then) {
    await s.then(page);
    await settle(page);
  }
}
