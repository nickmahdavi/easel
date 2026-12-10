// Section 8.3, Date extraction.
//
// The cases that test the model itself (does it find the date, is its quote exact, how long
// does it take) are skipped unless EASEL_TEST_PAID=1. The cases that test what Easel does with
// a found date (provenance, labels, review, edits, withdrawal) run with "[stand-in]" model
// output: helpers.standIn() writes the expected answer into the test database's
// extraction_cache, and Easel applies it through its normal cached-answer path.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { strToU8, zipSync } from 'fflate';
import { convert } from '../src/convert.ts';
import {
  ADMIN, type Browser, checkWithStandIn, compact, inOnePass, connectedState, easternToUtcStamp, EV, find, fixtureAnswers, one, PAID, paidOnly, postAnnouncement, reset, shownOnDates, signIn, standardState, startFakeModel,
  STUDENT_A, suite, toReview, dateChangedTag,
} from './helpers.ts';

const ctx = suite();

const inFeed = <E extends { summary: string }>(feed: { events: E[] }, title: RegExp) => feed.events.filter((e) => title.test(e.summary));

test('TC-EXT-01 dates are extracted automatically after ingestion', paidOnly, async () => {
  await reset(ctx);
  const a = await signIn(STUDENT_A);
  const started = Date.now();
  const s = await a.connectCanvas();
  assert.equal(s.error, null);
  assert.ok(Date.now() - started < 5 * 60_000, 'step 2: under 5 minutes');
  const events = await a.events();
  for (const [title, day] of [[EV.hw1, 7], [EV.hw2, -3], [EV.hw3, -5], [EV.hw4, -2], [EV.hw5, 10], [EV.midterm, 14], [EV.quiz1, 9], [EV.proposal, 21], [EV.diagnostic, -4]] as const) {
    const e = one(events, title);
    assert.equal(e.date, ctx.date(day), `step 3: ${e.title}`);
    assert.equal(e.needs_review, false, `step 3: ${e.title} needs no review`);
  }
  assert.deepEqual(toReview(events).map((e) => e.date), [ctx.date(30)], 'step 4: EV-7 is to review');
});

test('TC-EXT-02 [stand-in] each extracted item records where it came from', async () => {
  const a = await standardState(ctx);
  const events = await a.events();
  const midterm = await a.json(`/api/events/${one(events, EV.midterm).id}`);
  assert.equal(midterm.course_code, 'TEST 101', 'step 1');
  assert.equal(midterm.type, 'exam');
  assert.equal(midterm.date, ctx.date(14));
  assert.equal(midterm.time, '10:00');
  assert.equal(midterm.evidence.length, 1, 'step 2: one entry');
  assert.equal(midterm.evidence[0].source_kind, 'syllabus');
  assert.match(midterm.evidence[0].source_title, /syllabus/i);
  assert.equal(midterm.evidence[0].quote, `Midterm Exam: ${ctx.long(14)}, 10:00 to 11:15 AM.`, 'step 2: the quoted sentence');
  assert.equal(midterm.evidence[0].date, ctx.date(14), 'step 2: the date the source says');
  const src = await a.json(`/api/sources/${midterm.evidence[0].source_id}`);
  assert.equal(src.kind, 'syllabus', 'step 3: the source opens');
  assert.ok(src.first_seen_at, 'step 3: its history shows when it was first seen');

  const proposal = await a.json(`/api/events/${one(events, EV.proposal).id}`);
  assert.equal(proposal.evidence.length, 1, 'step 4');
  assert.equal(proposal.evidence[0].source_title, 'Project Guidelines.pdf');
  assert.equal(proposal.evidence[0].quote, `The project proposal is due ${ctx.plain(21)} at 5:00 PM.`, 'step 4: the sentence from page 2');
});

test('TC-EXT-03 [stand-in] each item carries a priority and a confidence', async () => {
  const a = await standardState(ctx);
  const events = await a.events();
  const midterm = one(events, EV.midterm);
  assert.equal(midterm.priority, 'high', 'steps 1, 3');
  const detail = await a.json(`/api/events/${midterm.id}`);
  assert.equal(detail.evidence[0].confidence, 'high', 'step 2');
  const final = await a.json(`/api/events/${one(events, EV.final).id}`);
  assert.equal(final.evidence[0].confidence, 'low', 'step 4');
  assert.ok(final.evidence[0].note, 'step 4: a sentence gives the reason');
  assert.equal(events.length, 10);
  for (const e of events) {
    assert.ok(['high', 'medium', 'low'].includes(e.priority), `step 5: ${e.title} priority ${e.priority}`);
    assert.ok(['high', 'medium', 'low', 'canvas'].includes(e.confidence), `step 5: ${e.title} confidence ${e.confidence}`);
  }
  for (const t of [EV.hw1, EV.hw2, EV.hw3, EV.hw4]) assert.equal(one(events, t).confidence, 'canvas', 'step 5: dates set in Canvas');
  for (const t of [EV.hw5, EV.midterm, EV.quiz1, EV.proposal, EV.diagnostic]) assert.equal(one(events, t).confidence, 'high');
  assert.equal(one(events, EV.final).confidence, 'low');
});

test('TC-EXT-04 [stand-in] low-confidence items are presented for review', async () => {
  const a = await standardState(ctx);
  const events = await a.events();
  const queue = toReview(events);
  assert.equal(queue.length, 1, 'step 1: the count is 1');
  assert.match(queue[0].title, EV.final, 'step 2');
  assert.equal(queue[0].conflict, false, 'step 2: tagged Unconfirmed, not Sources disagree');
  assert.equal(queue[0].user_status, null);
  assert.equal(queue[0].date, ctx.date(30), 'step 3: shown on its day');
  assert.equal(queue[0].on_calendar, false);
  assert.equal(inFeed(await a.feed(), EV.final).length, 0, 'step 4: not in the feed');
});

test('TC-EXT-05 [stand-in] confirm a low-confidence item', async () => {
  const a = await standardState(ctx);
  const id = one(await a.events(), EV.final).id;
  const r = await a.post(`/api/events/${id}`, { status: 'confirmed' });
  assert.equal(r.status, 200);
  assert.deepEqual(toReview(await a.events()), [], 'step 1: nothing to review');
  const detail = await a.json(`/api/events/${id}`);
  assert.equal(detail.needs_review, false, 'step 2');
  assert.equal(detail.on_calendar, true, 'step 2: On your calendar');
  const hit = inFeed(await a.feed(), EV.final);
  assert.equal(hit.length, 1, 'step 3');
  assert.equal(hit[0].dtstart, compact(ctx.date(30)));

  const undone = await a.post(`/api/events/${id}`, { status: null });
  assert.equal(undone.status, 200);
  assert.deepEqual(toReview(await a.events()).map((e) => e.id), [id], 'step 4: back in To review');
  assert.equal(inFeed(await a.feed(), EV.final).length, 0, 'step 4: out of the feed');
});

test('TC-EXT-06 [stand-in] deny a low-confidence item', async () => {
  const a = await standardState(ctx);
  const id = one(await a.events(), EV.final).id;
  assert.equal((await a.post(`/api/events/${id}`, { status: 'rejected' })).status, 200);
  const gone = async (step: string) => {
    const events = await a.events();
    assert.deepEqual(toReview(events), [], `${step}: not in To review`);
    assert.equal(find(shownOnDates(events), EV.final).length, 0, `${step}: not on Dates`);
    assert.equal(inFeed(await a.feed(), EV.final).length, 0, `${step}: not in the feed`);
  };
  await gone('steps 1-3');
  assert.equal((await a.check()).error, null);
  await gone('step 4');
  assert.equal((await a.events()).length, 10, 'no second copy of the item was made');
});

test('TC-EXT-07 [stand-in] reject an item that Easel was confident about', async () => {
  const a = await standardState(ctx);
  const id = one(await a.events(), EV.quiz1).id;
  const r = await a.post(`/api/events/${id}`, { status: 'rejected' });
  assert.equal(r.body.user_status, 'rejected', 'step 1');
  assert.equal(r.body.on_calendar, false, 'step 1: not on your calendar');
  assert.equal(find(shownOnDates(await a.events()), EV.quiz1).length, 0, 'step 1');
  assert.equal(inFeed(await a.feed(), EV.quiz1).length, 0, 'step 2');

  assert.equal((await a.get(`/api/events/${id}`)).status, 200, 'step 3: the item can still be opened');
  await a.post(`/api/events/${id}`, { status: null });
  assert.equal(find(shownOnDates(await a.events()), EV.quiz1).length, 1, 'step 3: back on Dates');
  assert.equal(inFeed(await a.feed(), EV.quiz1).length, 1, 'step 3: back in the feed');
});

test('TC-EXT-08 [stand-in] correct a wrong date, time or title (steps 3-7)', async () => {
  const a = await standardState(ctx);
  const before = one(await a.events(), EV.hw5);
  assert.deepEqual([before.title, before.date, before.time], ['Homework 5', ctx.date(10), null], 'step 1: current values');

  const saved = await a.post(`/api/events/${before.id}`, { title: 'Homework 5 (written part)', date: ctx.date(11), time: '17:00' });
  assert.equal(saved.status, 200, 'step 3');
  assert.deepEqual([saved.body.title, saved.body.date, saved.body.time, saved.body.edited], ['Homework 5 (written part)', ctx.date(11), '17:00', true]);

  const check = async (step: string) => {
    const hits = find(await a.events(), EV.hw5);
    assert.equal(hits.length, 1, `${step}: listed once`);
    assert.deepEqual([hits[0].id, hits[0].title, hits[0].date, hits[0].time], [before.id, 'Homework 5 (written part)', ctx.date(11), '17:00'], step);
    const f = inFeed(await a.feed(), EV.hw5);
    assert.equal(f.length, 1, step);
    assert.equal(f[0].summary, 'TEST 101: Homework 5 (written part)', step);
    assert.equal(f[0].dtstart, easternToUtcStamp(ctx.date(11), '17:00'), `${step}: 5:00 PM Eastern in UTC`);
  };
  await check('steps 4-5');
  assert.equal((await a.check()).error, null);
  await check('step 6: the edit is kept after another check');

  const restored = await a.post(`/api/events/${before.id}`, { title: null, date: null, time: null });
  assert.deepEqual([restored.body.title, restored.body.date, restored.body.time, restored.body.edited], ['Homework 5', ctx.date(10), null, false], 'step 7');
});

test('TC-EXT-09 [stand-in] invalid edits are refused by the server', async () => {
  const a = await standardState(ctx);
  const before = one(await a.events(), EV.hw5);
  for (const [body, message] of [
    [{ date: '2027-13-45' }, 'date must be YYYY-MM-DD'],
    [{ time: '25:00' }, 'time must be HH:MM'],
    [{ status: 'maybe' }, 'status must be confirmed, rejected or null'],
    [{ title: '' }, 'Enter a title'], // steps 5 and 6: an empty title, or one of spaces only
    [{ title: '   ' }, 'Enter a title'],
    [{ title: '', date: null, time: null }, 'Enter a title'],
  ] as const) {
    const r = await a.post(`/api/events/${before.id}`, body);
    assert.equal(r.status, 400, JSON.stringify(body));
    assert.equal(r.body.error, message);
  }
  const after = one(await a.events(), EV.hw5);
  assert.deepEqual([after.title, after.date, after.time, after.user_status, after.edited], [before.title, before.date, before.time, null, false], 'step 4');

  // Discarding an edit is its own request (title: null), and a title is stored without the spaces around it.
  const edited = await a.post(`/api/events/${before.id}`, { title: '  Homework five  ' });
  assert.deepEqual([edited.status, edited.body.title, edited.body.edited], [200, 'Homework five', true]);
  const discarded = await a.post(`/api/events/${before.id}`, { title: null });
  assert.deepEqual([discarded.status, discarded.body.title, discarded.body.edited], [200, before.title, false]);
});

test('TC-EXT-09 (extra) [stand-in] other malformed edits are refused with 400, not accepted and not a server error', async () => {
  const a = await standardState(ctx);
  const before = one(await a.events(), EV.hw5);
  const wrong: string[] = [];
  for (const body of [{ date: '2027-02-30' }, { date: '2027-04-31' }, { date: 20270101 }, { date: '' }, { time: '24:00' }, { time: 1700 }, { time: '9:00' }, { status: 'CONFIRMED' }, { status: 1 }, { date: ['2027-01-01'] }]) {
    const r = await a.post(`/api/events/${before.id}`, body);
    if (r.status !== 400) wrong.push(`${JSON.stringify(body)} -> ${r.status} ${r.text}`);
    if (r.status === 200) await a.post(`/api/events/${before.id}`, { title: null, date: null, time: null, status: null });
  }
  assert.deepEqual(wrong, [], 'each of these should be refused with status 400');
  const bad = await a.request('POST', `/api/events/${before.id}`, undefined, { 'content-type': 'application/json' });
  assert.ok([200, 400].includes(bad.status), 'an empty body is harmless');
  const res = await fetch(`http://localhost:4327/api/events/${before.id}`, { method: 'POST', headers: { cookie: `easel_session=${a.cookie}`, 'content-type': 'application/json' }, body: '{not json' });
  assert.equal(res.status, 400);
  const after = one(await a.events(), EV.hw5);
  assert.deepEqual([after.title, after.date, after.time, after.edited], [before.title, before.date, before.time, false]);
});

test('TC-EXT-10 a new date reaches the calendar and the feed within 5 minutes', paidOnly, async () => {
  const a = await standardState(ctx);
  ctx.mock.control({ op: 'add', kind: 'announcement', fields: { title: 'Lab report', message: `<p>The lab report is due ${ctx.plain(15)} at 9:00 AM.</p>` } });
  const started = Date.now();
  assert.equal((await a.check()).error, null);
  const e = one(await a.events(), /lab report/i);
  assert.deepEqual([e.date, e.time], [ctx.date(15), '09:00'], 'step 3');
  const f = inFeed(await a.feed(), /lab report/i);
  assert.equal(f.length, 1, 'step 4');
  assert.equal(f[0].dtstart, easternToUtcStamp(ctx.date(15), '09:00'));
  assert.ok(Date.now() - started < 5 * 60_000);
});

test('TC-EXT-10 [stand-in] once a new document has been read, its date is on Dates and in the feed at once', async () => {
  const a = await standardState(ctx);
  await postAnnouncement(ctx, a, 'Lab report', `The lab report is due ${ctx.plain(15)} at 9:00 AM.`, [{ title: 'Lab report', date: ctx.date(15), time: '09:00' }]);
  const e = one(await a.events(), /lab report/i);
  assert.deepEqual([e.date, e.time, e.on_calendar], [ctx.date(15), '09:00', true]);
  const f = inFeed(await a.feed(), /lab report/i);
  assert.equal(f.length, 1);
  assert.equal(f[0].summary, 'TEST 101: Lab report');
  assert.equal(f[0].dtstart, easternToUtcStamp(ctx.date(15), '09:00'));
});

const syllabusBody = async (a: Browser) => (await a.source(/syllabus/i, 'syllabus')).revisions[0].content.body as string;
/** The teacher changes the Homework 5 sentence in the syllabus from D+10 to D+12. */
const moveHw5 = (body: string) => () => {
  const from = `Homework 5 is due ${ctx.plain(10)}.`;
  assert.ok(body.includes(from));
  ctx.mock.control({ op: 'update', kind: 'syllabus', id: 1001, fields: { body: body.replace(from, `Homework 5 is due ${ctx.plain(12)}.`) } });
};
const hw5Moved = () => {
  const items = fixtureAnswers(ctx)['TEST 101 syllabus'];
  items[1].date = ctx.date(12);
  return { 'TEST 101 syllabus': items };
};

test('TC-EXT-11 [stand-in] a date in an edited document is updated (document read in the same check, as with EASEL_AUTO_EXTRACT=1)', async () => {
  let uidBefore = '';
  let midtermUid = '';
  const body = await syllabusBody(await standardState(ctx));
  const a = await inOnePass(ctx, {
    prepare: async (x) => {
      const feed = await x.feed();
      uidBefore = inFeed(feed, EV.hw5)[0].uid;
      midtermUid = inFeed(feed, EV.midterm)[0].uid;
    },
    teacher: moveHw5(body),
    answers: hw5Moved(),
  });

  const hits = find(shownOnDates(await a.events()), EV.hw5);
  assert.deepEqual(hits.map((e) => e.date), [ctx.date(12)], 'step 2: one Homework 5, under D+12, none under D+10');
  const feed = await a.feed();
  const f = inFeed(feed, EV.hw5);
  assert.equal(f.length, 1, 'step 4: exactly one in the feed');
  assert.equal(f[0].dtstart, compact(ctx.date(12)), 'step 4: dated D+12');
  assert.equal(inFeed(feed, EV.midterm)[0].uid, midtermUid, 'the other syllabus dates keep their identity');
  assert.deepEqual(
    { dateChangedTag: dateChangedTag(hits[0]), sameUid: f[0].uid === uidBefore },
    { dateChangedTag: true, sameUid: true },
    'step 3: bold with the tag "Date changed"; and (SI-4.2) the moved item keeps its UID in the feed',
  );
});

test('TC-EXT-11 (extra) [stand-in] a decision about an item survives its date being edited in the document', async () => {
  // Extract.Scan.Check: the student removed Homework 5 from the calendar; the teacher then moves it by two days.
  const body = await syllabusBody(await standardState(ctx));
  const a = await inOnePass(ctx, {
    prepare: async (x) => void (await x.post(`/api/events/${one(await x.events(), EV.hw5).id}`, { status: 'rejected' })),
    teacher: moveHw5(body),
    answers: hw5Moved(),
  });
  const all = find(await a.events(), EV.hw5);
  assert.deepEqual(all.map((e) => [e.date, e.user_status]), [[ctx.date(12), 'rejected']], 'one Homework 5, moved, still removed by the student');
});

test('TC-EXT-11 (extra) [stand-in] an edited document read at a LATER check (the default, EASEL_AUTO_EXTRACT off): its other dates keep their identity and decisions', async () => {
  // SI-4.2 and Extract.Scan.Check. The syllabus gets a sentence that has nothing to do with any date.
  const a = await standardState(ctx);
  const before = await a.feed();
  const uid = (t: RegExp, feed = before) => inFeed(feed, t).map((e) => e.uid);
  const finalId = one(await a.events(), EV.final).id;
  await a.post(`/api/events/${finalId}`, { status: 'confirmed' });
  ctx.mock.control({ op: 'update', kind: 'syllabus', id: 1001, fields: { body: `${await syllabusBody(a)}\n<p>Bring a calculator to every class.</p>` } });
  await checkWithStandIn(ctx, a, { 'TEST 101 syllabus': fixtureAnswers(ctx)['TEST 101 syllabus'] });

  const events = await a.events();
  const after = await a.feed();
  const finals = find(events, EV.final);
  assert.deepEqual(
    {
      midtermUid: uid(EV.midterm, after), hw5Uid: uid(EV.hw5, after), diagnosticUid: uid(EV.diagnostic, after),
      finalItems: finals.map((e) => [e.id, e.user_status, e.gone]),
      toReview: toReview(events).map((e) => e.title),
      taggedDateChanged: events.filter(dateChangedTag).map((e) => e.title),
    },
    {
      midtermUid: uid(EV.midterm), hw5Uid: uid(EV.hw5), diagnosticUid: uid(EV.diagnostic),
      finalItems: [[finalId, 'confirmed', false]],
      toReview: [],
      taggedDateChanged: [],
    },
  );
});

test('TC-EXT-11 (extra) [stand-in] while an edited document is waiting to be read, its dates stay on the calendar', async () => {
  // Between the check that finds the edit and the read (default configuration: until an operator runs `npm run extract`).
  const a = await standardState(ctx);
  ctx.mock.control({ op: 'update', kind: 'syllabus', id: 1001, fields: { body: `${await syllabusBody(a)}\n<p>Bring a calculator to every class.</p>` } });
  const s = await a.check();
  assert.equal(s.unread, 1, 'the edited syllabus is waiting to be read');
  const feed = await a.feed();
  assert.deepEqual(
    [EV.midterm, EV.hw5, EV.diagnostic].map((t) => inFeed(feed, t).length),
    [1, 1, 1],
    'Midterm Exam, Homework 5 and Diagnostic exam in the feed',
  );
});

test('TC-EXT-12 [stand-in] dates from a removed document are withdrawn', async () => {
  const a = await standardState(ctx);
  assert.equal(find(await a.events(), EV.quiz1).length, 1);
  ctx.mock.control({ op: 'delete', kind: 'announcement', id: 3001 });
  assert.equal((await a.check()).error, null, 'step 1');
  assert.equal(find(await a.events(), EV.quiz1).length, 0, 'step 2');
  assert.equal(inFeed(await a.feed(), EV.quiz1).length, 0, 'step 3');
  const row = (await a.sources()).find((s) => s.title === 'Quiz 1' && s.kind === 'announcement');
  assert.ok(row?.deleted_at, 'step 4');
  assert.match((await a.json(`/api/sources/${row.id}`)).revisions[0].content.message, /Quiz 1 will be held/, 'step 4: still readable');
  assert.equal((await a.events()).length, 9, 'the other dates are untouched');
});

test('TC-EXT-13 [stand-in] a confirmed date survives the removal of its source', async () => {
  const a = await standardState(ctx);
  const id = one(await a.events(), EV.final).id;
  await a.post(`/api/events/${id}`, { status: 'confirmed' });
  const syllabus = await a.source(/syllabus/i, 'syllabus');
  const body: string = syllabus.revisions[0].content.body;
  const sentence = `<p>Final project presentations are tentatively ${ctx.plain(30)}, subject to change.</p>`;
  assert.ok(body.includes(sentence));
  ctx.mock.control({ op: 'update', kind: 'syllabus', id: 1001, fields: { body: body.replace(sentence, '') } });
  const answers = fixtureAnswers(ctx)['TEST 101 syllabus'].filter((i) => !EV.final.test(i.title));
  await checkWithStandIn(ctx, a, { 'TEST 101 syllabus': answers });

  const e = one(await a.events(), EV.final);
  assert.equal(e.id, id, 'step 2: still shown');
  assert.equal(e.gone, true, 'step 2: with the notice that no source mentions it any more');
  assert.equal(e.date, ctx.date(30));
  const f = inFeed(await a.feed(), EV.final);
  assert.equal(f.length, 1, 'step 3: still in the feed');
  assert.equal(f[0].dtstart, compact(ctx.date(30)));
});

test('TC-EXT-13 (extra) [stand-in] an unconfirmed date is withdrawn when its sentence is removed', async () => {
  const a = await standardState(ctx);
  const body: string = (await a.source(/syllabus/i, 'syllabus')).revisions[0].content.body;
  ctx.mock.control({ op: 'update', kind: 'syllabus', id: 1001, fields: { body: body.replace(`<p>Diagnostic exam: ${ctx.plain(-4)}, in class.</p>`, '') } });
  await checkWithStandIn(ctx, a, { 'TEST 101 syllabus': fixtureAnswers(ctx)['TEST 101 syllabus'].filter((i) => !EV.diagnostic.test(i.title)) });
  assert.equal(find(await a.events(), EV.diagnostic).length, 0);
  assert.equal(inFeed(await a.feed(), EV.diagnostic).length, 0);
  assert.equal(find(await a.events(), EV.midterm).length, 1, 'the other syllabus dates stay');
});

test('TC-EXT-14 steps 2-3: documents without dates, images and reference documents are not queued for the model', async () => {
  const a = await connectedState(ctx);
  const rows = await ctx.sql<{ title: string; status: string }[]>`
    SELECT s.title, x.status FROM extraction_runs x JOIN revisions r ON r.id = x.revision_id JOIN sources s ON s.id = r.source_id ORDER BY s.title`;
  const status = Object.fromEntries(rows.map((r) => [r.title, r.status]));
  assert.equal(status['Welcome'], 'no_dates', 'step 2');
  assert.equal(status['Course Policies'], 'no_dates', 'step 2');
  assert.equal(status['Standards Reference.pdf'], 'reference_document', 'step 2');
  assert.equal(status['diagram.png'], 'no_dates', 'an image is never sent');
  // What is left waiting for the model is exactly the fixture items that contain a date.
  const waiting = (await a.json('/api/sync')).unread;
  assert.equal(waiting, 3, 'syllabus, Quiz 1 and Project Guidelines.pdf are waiting; nothing else');
  const dateless = (await ctx.sql`SELECT count(*)::int AS n FROM extractions`)[0].n;
  assert.equal(dateless, 0, 'step 3: no dated item exists from any document before the model has read it');
});

test('TC-EXT-14 [stand-in] steps 2-3 after reading: items with dates are ok and nothing comes from the skipped documents', async () => {
  const a = await standardState(ctx);
  const rows = await ctx.sql<{ title: string; status: string }[]>`
    SELECT s.title, x.status FROM extraction_runs x JOIN revisions r ON r.id = x.revision_id JOIN sources s ON s.id = r.source_id ORDER BY s.title`;
  const status = Object.fromEntries(rows.map((r) => [r.title, r.status]));
  for (const t of ['TEST 101 syllabus', 'Quiz 1', 'Project Guidelines.pdf']) assert.equal(status[t], 'ok', `step 2: ${t}`);
  const from = await ctx.sql<{ title: string }[]>`SELECT DISTINCT s.title FROM event_evidence v JOIN sources s ON s.id = v.source_id`;
  for (const t of ['Standards Reference.pdf', 'Welcome', 'Course Policies', 'diagram.png']) assert.ok(!from.some((r) => r.title === t), `step 3: an item comes from ${t}`);
  assert.equal((await a.json('/api/sync')).unread, 0);
});

test('TC-EXT-14 step 4: the number of documents read by the model', paidOnly, async () => {
  const a = await standardState(ctx);
  void a;
  const admin = await signIn(ADMIN);
  const overview = await admin.json('/api/admin');
  assert.ok(overview.model_calls <= 8, `the model read ${overview.model_calls} documents`);
  assert.ok(overview.model_calls >= 3);
});

// TC-EXT-15 costs nothing: the model's address is pointed at a port nothing listens on, so every
// request fails to connect and the three retries (2, 6 and 18 seconds) run for real. About 27 seconds.
const offline = PAID ? { skip: 'not run with the real model' } : {};
test('TC-EXT-15 steps 1-6: a failed extraction is retried and left pending', offline, async () => {
  const a = await standardState(ctx); // the fixture's own documents are answered from the stand-in cache
  await ctx.restartServer({ EASEL_AUTO_EXTRACT: '1', ANTHROPIC_BASE_URL: 'http://127.0.0.1:9', ANTHROPIC_API_KEY: '' });
  try {
    const b = await signIn(STUDENT_A);
    const eventsBefore = (await b.events()).length;
    ctx.mock.control({ op: 'add', kind: 'announcement', fields: { title: 'Essay', message: `<p>The essay is due ${ctx.plain(18)}.</p>` } });
    const started = Date.now();
    const posted = await b.post('/api/sync');
    assert.equal(posted.status, 200);
    const s = await b.waitSync(120_000);
    const took = Date.now() - started;
    assert.equal(s.error, null, 'step 1: the check finishes');
    assert.ok(took > 24_000 && took < 60_000, `step 2: retries after 2, 6 and 18 seconds; the check took ${took} ms`);
    assert.match(ctx.serverLog(), /extraction failed for revision \d+ \(Essay\), attempt 1: /, 'step 2');
    const events = await b.events();
    assert.equal(find(events, /essay/i).length, 0, 'step 3');
    assert.equal(events.length, eventsBefore, 'step 3: earlier dates are still shown');
    const row = (await b.sources()).find((x) => x.title === 'Essay');
    assert.equal(row.extraction_pending, true, 'step 4');
    assert.equal((await b.json(`/api/sources/${row.id}`)).extraction_pending, true, 'step 5');
    const [run] = await ctx.sql`SELECT x.status, x.error FROM extraction_runs x JOIN revisions r ON r.id = x.revision_id JOIN sources s ON s.id = r.source_id WHERE s.title = 'Essay'`;
    assert.equal(run.status, 'pending', 'step 6');
    assert.ok(run.error, 'step 6');
  } finally {
    await ctx.restartServer();
  }
  void a;
});

test('TC-EXT-15 steps 7-8 [fake model]: the pending document is read at the next check', async () => {
  // A local fake model refuses the Essay once (an error that is not retried, so no waiting), then answers.
  const fake = await startFakeModel();
  let refuse = true;
  fake.answer = (prompt) => (!prompt.includes('The essay is due') ? [] : refuse ? 400 : [{ title: 'Essay', date: ctx.date(18) }]);
  await ctx.restartServer({ EASEL_AUTO_EXTRACT: '1', ANTHROPIC_BASE_URL: fake.url });
  try {
    const a = await connectedState(ctx);
    ctx.mock.control({ op: 'add', kind: 'announcement', fields: { title: 'Essay', message: `<p>The essay is due ${ctx.plain(18)}.</p>` } });
    assert.equal((await a.check()).error, null);
    const pending = (await a.sources()).find((x) => x.title === 'Essay');
    assert.equal(pending.extraction_pending, true, 'precondition (steps 1-6): the Essay is pending');
    assert.equal(find(await a.events(), /essay/i).length, 0);

    refuse = false; // step 7: the model answers again
    const s = await a.check();
    assert.equal(s.error, null, 'step 7');
    const essay = one(await a.events(), /essay/i, 'step 8: the Essay date is shown');
    assert.equal(essay.date, ctx.date(18), 'step 8');
    const row = (await a.sources()).find((x) => x.title === 'Essay');
    assert.equal(row.extraction_pending, false, 'step 8: the document is no longer marked');
    const [run] = await ctx.sql`SELECT x.status, x.error FROM extraction_runs x JOIN revisions r ON r.id = x.revision_id JOIN sources s ON s.id = r.source_id WHERE s.title = 'Essay'`;
    assert.equal(run.status, 'ok');
    assert.equal(run.error, null);
  } finally {
    await ctx.restartServer();
    await fake.close();
  }
});

test('TC-EXT-15 (extra) [fake model]: a document that keeps failing is tried four times with growing waits, then left alone until it changes', async () => {
  const fake = await startFakeModel();
  let essayRequests = 0;
  fake.answer = (prompt) => (prompt.includes('The essay is due') ? (essayRequests++, 400) : []);
  await ctx.restartServer({ EASEL_AUTO_EXTRACT: '1', ANTHROPIC_BASE_URL: fake.url });
  const run = async () => (await ctx.sql`SELECT x.status, x.attempts, x.error FROM extraction_runs x JOIN revisions r ON r.id = x.revision_id JOIN sources s ON s.id = r.source_id AND s.current_revision_id = r.id WHERE s.title = 'Essay'`)[0];
  const age = (minutes: number) => ctx.sql`UPDATE extraction_runs x SET ran_at = now() - make_interval(mins => ${minutes}) FROM revisions r JOIN sources s ON s.id = r.source_id WHERE r.id = x.revision_id AND s.title = 'Essay'`;
  try {
    const a = await connectedState(ctx);
    const id = ctx.mock.control({ op: 'add', kind: 'announcement', fields: { title: 'Essay', message: `<p>The essay is due ${ctx.plain(18)}.</p>` } }).id;

    await a.check();
    assert.deepEqual([essayRequests, (await run()).status, (await run()).attempts], [1, 'pending', 1], 'first failure: pending');
    await a.check();
    assert.deepEqual([essayRequests, (await run()).attempts], [2, 2], 'the next check tries again at once');
    await a.check();
    assert.equal(essayRequests, 2, 'after two failures the next check does not ask again: an hour must pass');
    assert.equal((await a.json('/api/sync')).unread, 1, 'it still counts as unread while it will be tried again');
    await age(61);
    await a.check();
    assert.deepEqual([essayRequests, (await run()).status, (await run()).attempts], [3, 'pending', 3], 'tried again after an hour');
    await age(61);
    await a.check();
    assert.equal(essayRequests, 3, 'after three failures an hour is not enough: four hours must pass');
    await age(241);
    await a.check();
    assert.deepEqual([essayRequests, (await run()).status, (await run()).attempts], [4, 'failed', 4], 'the fourth failure is the last');
    assert.match(ctx.serverLog(), /extraction failed for revision \d+ \(Essay\), attempt 4, will not be tried again/);

    await age(100_000);
    await a.check();
    assert.equal(essayRequests, 4, 'it is never sent again as it stands');
    const row = (await a.sources()).find((x) => x.title === 'Essay');
    assert.equal(row.extraction_pending, true, 'the document is still marked as not read');
    assert.equal(row.extraction_failed, true);
    assert.equal((await a.json(`/api/sources/${row.id}`)).extraction_failed, true);
    assert.equal((await a.json('/api/sync')).unread, 0, 'it no longer counts as waiting to be read');

    // The teacher edits it: a new version is a new document as far as reading goes.
    fake.answer = (prompt) => (prompt.includes('The essay is due') ? (essayRequests++, [{ title: 'Essay', date: ctx.date(19) }]) : []);
    ctx.mock.control({ op: 'update', kind: 'announcement', id, fields: { message: `<p>The essay is due ${ctx.plain(19)}. Typed, please.</p>` } });
    await a.check();
    assert.equal(essayRequests, 5, 'the changed document is read');
    assert.equal(one(await a.events(), /essay/i).date, ctx.date(19));
    assert.equal((await a.sources()).find((x) => x.title === 'Essay').extraction_pending, false);
  } finally {
    await ctx.restartServer();
    await fake.close();
  }
});

test('TC-EXT-15 (extra) [fake model]: an answer cut off or declined is not asked for again', async () => {
  const fake = await startFakeModel();
  const asked = { Essay: 0, Report: 0 };
  fake.answer = (prompt) => (prompt.includes('The essay is due') ? (asked.Essay++, 'max_tokens') : prompt.includes('The report is due') ? (asked.Report++, 'refusal') : []);
  await ctx.restartServer({ EASEL_AUTO_EXTRACT: '1', ANTHROPIC_BASE_URL: fake.url });
  try {
    const a = await connectedState(ctx);
    ctx.mock.control({ op: 'add', kind: 'announcement', fields: { title: 'Essay', message: `<p>The essay is due ${ctx.plain(18)}.</p>` } });
    ctx.mock.control({ op: 'add', kind: 'announcement', fields: { title: 'Report', message: `<p>The report is due ${ctx.plain(19)}.</p>` } });
    assert.equal((await a.check()).error, null);
    assert.equal((await a.check()).error, null);
    assert.deepEqual(asked, { Essay: 1, Report: 1 }, 'each was sent once, and not again at the second check');
    const runs = await ctx.sql`SELECT s.title, x.status, x.error FROM extraction_runs x JOIN revisions r ON r.id = x.revision_id JOIN sources s ON s.id = r.source_id WHERE s.title IN ('Essay', 'Report') ORDER BY s.title`;
    assert.deepEqual(runs.map((r) => [r.title, r.status]), [['Essay', 'failed'], ['Report', 'failed']]);
    assert.match(runs[0].error, /cut off/);
    assert.match(runs[1].error, /declined/);
    assert.ok((await a.sources()).filter((x) => x.extraction_failed).length === 2);
  } finally {
    await ctx.restartServer();
    await fake.close();
  }
});

test('(extra) [fake model]: the daily limit on the host key stops reading for the day, but not for an account with its own key', async () => {
  // Each answer from the fake model is charged as 120 tokens, so a limit of 200 allows two.
  const fake = await startFakeModel();
  await reset(ctx);
  await ctx.restartServer({ EASEL_AUTO_EXTRACT: '1', ANTHROPIC_BASE_URL: fake.url, EASEL_HOST_DAILY_TOKENS: '200' });
  try {
    const a = await signIn(STUDENT_A);
    assert.equal((await a.connectCanvas()).error, null);
    assert.equal(fake.keys.length, 1, 'first check: one document is read, and the rest wait because the limit could be passed');
    const unread = (await a.json('/api/sync')).unread;
    assert.ok(unread >= 2, `several documents are still unread (${unread})`);
    await a.check();
    assert.equal(fake.keys.length, 2, 'second check: 120 of 200 tokens used, so one more is read');
    await a.check();
    assert.equal(fake.keys.length, 2, 'third check: 240 tokens used, nothing more is sent today');
    assert.match(ctx.serverLog(), /daily limit of 200 tokens is reached/);
    assert.equal((await a.json('/api/sync')).unread, unread - 1, 'the documents are left unread');
    const runs = await ctx.sql`SELECT status FROM extraction_runs WHERE status IN ('pending', 'failed')`;
    assert.equal(runs.length, 0, 'none is recorded as a failure');

    const admin = await signIn(ADMIN);
    const overview = await admin.json('/api/admin');
    assert.equal(overview.host_daily_limit, 200);
    assert.equal(overview.host_tokens_today, 240);

    // An account with its own key is not limited, and what it reads is then free to everyone.
    await a.post('/api/llm-key', { key: 'sk-ant-test-personal-key-not-real-000000' });
    await a.check();
    assert.ok(fake.keys.length > 2, 'the remaining documents are read with the personal key');
    assert.ok(fake.keys.slice(2).every((k) => k === 'sk-ant-test-personal-key-not-real-000000'));
    assert.equal((await a.json('/api/sync')).unread, 0);
    assert.equal((await admin.json('/api/admin')).host_tokens_today, 240, 'none of it was charged to the host');
  } finally {
    await ctx.restartServer();
    await fake.close();
  }
});

test('TC-EXT-16 step 1 (conversion only, src/convert.ts called directly): text is extracted from Word, PowerPoint, Excel and plain text', async () => {
  // The Canvas mock cannot add files, so this does not go through a check of Canvas.
  const zip = (files: Record<string, string>) => Buffer.from(zipSync(Object.fromEntries(Object.entries(files).map(([k, v]) => [k, strToU8(v)]))));
  const docx = await convert(zip({ 'word/document.xml': `<w:document><w:body><w:p><w:r><w:t>Reading response due ${ctx.plain(22)}.</w:t></w:r></w:p></w:body></w:document>` }), 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', 'plan.docx');
  assert.equal(docx.text, `Reading response due ${ctx.plain(22)}.`);
  const slide = (t: string) => `<p:sld><p:cSld><p:spTree><p:sp><p:txBody><a:p><a:r><a:t>${t}</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>`;
  const pptx = await convert(zip({ 'ppt/slides/slide1.xml': slide('Title'), 'ppt/slides/slide2.xml': slide('Agenda'), 'ppt/slides/slide3.xml': slide(`Poster session on ${ctx.plain(23)}.`) }), 'application/vnd.openxmlformats-officedocument.presentationml.presentation', 'slides.pptx');
  assert.match(pptx.text ?? '', new RegExp(`\\[slide 3\\]\\nPoster session on ${ctx.plain(23)}\\.`), 'the sentence is attributed to slide 3');
  const xlsx = await convert(zip({ 'xl/sharedStrings.xml': `<sst><si><t>Peer review due ${ctx.plain(24)}</t></si></sst>` }), 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 'schedule.xlsx');
  assert.equal(xlsx.text, `Peer review due ${ctx.plain(24)}`);
  const txt = await convert(Buffer.from(`Take-home quiz due ${ctx.plain(25)}.`), 'text/plain', 'notes.txt');
  assert.equal(txt.text, `Take-home quiz due ${ctx.plain(25)}.`);
});

test('TC-EXT-16 steps 1-3 through Canvas: four new files give four dated items', { skip: 'the Canvas mock cannot add a file to the course or a module; also needs the model (EASEL_TEST_PAID=1)' }, () => {});

test('TC-EXT-16 step 4: pictures inside documents are stored separately (not built)', { todo: 'not built: text only (Estimate.Ingest.Process)' }, () => {
  assert.fail('src/convert.ts extracts text only');
});
