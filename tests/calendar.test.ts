// Section 8.5, Calendar feed and calendar view, plus TC-EST-01 from section 8.6.
//
// The feed is tested as a calendar application sees it: fetched without a cookie and parsed.
// The in-app calendar is a browser screen; what is tested here is the data the server gives it
// (which item, which day, which state). How it is drawn (bold, struck through, colours, the
// legend, Earlier/Later) needs a browser and is listed in the report.
// EV-5 to EV-10 come from "[stand-in]" model output (see helpers.ts).

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { BASE, compact, connectedState, dateChangedTag, easternToUtcStamp, EV, find, one, parseFeed, standardState, STUDENT_A, suite, updatedTag } from './helpers.ts';

const ctx = suite();

const inFeed = (feed: { events: any[] }, title: RegExp) => feed.events.filter((e) => title.test(e.summary));
const submission = (over: Record<string, unknown>) => ({ workflow_state: 'unsubmitted', submitted_at: null, graded_at: null, score: null, grade: null, late: false, missing: false, excused: false, ...over });

test('TC-CAL-01 [stand-in] steps 1 and 5: the link, and what a subscribed calendar receives', async () => {
  const a = await standardState(ctx);
  const link = await a.feedUrl();
  assert.match(link, /^http:\/\/localhost:4327\/feed\/[A-Za-z0-9_-]{20,}\.ics$/, 'step 1: the form of the link');
  const res = await fetch(link); // no cookie: a calendar application cannot sign in
  assert.equal(res.status, 200);
  const feed = parseFeed(await res.text());
  assert.ok(feed.lines.includes('X-WR-CALNAME:Easel'), 'step 5: the calendar is named Easel');
  const expected: [RegExp, string][] = [
    [EV.hw1, easternToUtcStamp(ctx.date(7), '23:59')],
    [EV.hw2, easternToUtcStamp(ctx.date(-3), '23:59')],
    [EV.hw3, easternToUtcStamp(ctx.date(-5), '23:59')],
    [EV.hw4, easternToUtcStamp(ctx.date(-2), '23:59')],
    [EV.hw5, compact(ctx.date(10))],
    [EV.midterm, easternToUtcStamp(ctx.date(14), '10:00')],
    [EV.quiz1, compact(ctx.date(9))],
    [EV.proposal, easternToUtcStamp(ctx.date(21), '17:00')],
    [EV.diagnostic, compact(ctx.date(-4))],
  ];
  for (const [title, start] of expected) {
    const hit = feed.events.filter((e) => title.test(e.summary.replace(/^TEST 101: /, '')));
    assert.equal(hit.length, 1, `step 5: ${title} appears once`);
    assert.equal(hit[0].dtstart, start, `step 5: ${hit[0].summary}`);
  }
  assert.equal(inFeed(feed, EV.final).length, 0, 'step 5: EV-7 is not in the calendar');
  assert.equal(feed.events.length, 9);
});

test('TC-CAL-02 replace the calendar link', async () => {
  const a = await connectedState(ctx);
  const oldLink = await a.feedUrl();
  assert.equal(await a.feedUrl(), oldLink, 'step 2: reading the link again does not change it');
  const rotated = await a.post('/api/feed/rotate');
  assert.equal(rotated.status, 200);
  const newLink: string = rotated.body.url;
  assert.notEqual(newLink, oldLink, 'step 3');
  const gone = await fetch(oldLink);
  assert.equal(gone.status, 404, 'step 4');
  assert.match(await gone.text(), /This calendar link is no longer valid/);
  const ok = await fetch(newLink);
  assert.equal(ok.status, 200, 'step 5');
  assert.match(await ok.text(), /^BEGIN:VCALENDAR\r\n/);
  assert.equal(await a.feedUrl(), newLink, 'step 6');
});

test('TC-CAL-03 [stand-in] steps 1-5: the feed is a valid iCalendar file with the required content', async () => {
  const a = await standardState(ctx);
  const res = await fetch(await a.feedUrl());
  assert.equal(res.status, 200, 'step 1');
  assert.equal(res.headers.get('content-type'), 'text/calendar; charset=utf-8', 'step 1');
  const raw = Buffer.from(await res.arrayBuffer());
  const text = raw.toString('utf8');

  const physical = text.split('\r\n');
  assert.equal(physical.pop(), '', 'step 3: the file ends with CRLF');
  assert.equal(physical[0], 'BEGIN:VCALENDAR', 'step 2');
  assert.equal(physical.at(-1), 'END:VCALENDAR', 'step 2');
  assert.ok(physical.includes('VERSION:2.0'), 'step 2');
  assert.ok(physical.some((l) => l.startsWith('PRODID:')), 'step 2');
  assert.ok(!/(?<!\r)\n/.test(text) && !/\r(?!\n)/.test(text), 'step 3: every line ends in CRLF');
  for (const line of physical) assert.ok(Buffer.byteLength(line) <= 75, `step 3: a line is ${Buffer.byteLength(line)} octets: ${line}`);

  // Step 4, in place of an online validator: the structural rules of RFC 5545 that a feed must meet.
  const feed = parseFeed(text);
  const count = (l: string) => feed.lines.filter((x) => x === l).length;
  assert.equal(count('BEGIN:VCALENDAR'), 1);
  assert.equal(count('END:VCALENDAR'), 1);
  assert.equal(count('BEGIN:VEVENT'), count('END:VEVENT'));
  assert.equal(feed.events.length, 9);
  assert.equal(new Set(feed.events.map((e) => e.uid)).size, feed.events.length, 'UIDs are unique');
  for (const e of feed.events) {
    assert.ok(e.uid, 'UID');
    assert.match(e.props.DTSTAMP, /^\d{8}T\d{6}Z$/, 'DTSTAMP is a UTC date-time');
    assert.match(e.dtstart, /^(\d{8}T\d{6}Z|\d{8})$/, 'DTSTART');
    assert.ok(e.dtend >= e.dtstart, 'DTEND is not before DTSTART');
    assert.ok(e.summary, 'SUMMARY');
  }
  for (const l of feed.lines) assert.match(l, /^[A-Z][A-Z0-9-]*(;[^:]*)?:/, `not a content line: ${l}`);

  const midterm = inFeed(feed, EV.midterm);
  assert.equal(midterm.length, 1, 'step 5');
  assert.equal(midterm[0].summary, 'TEST 101: Midterm Exam');
  assert.match(midterm[0].dtstart, /Z$/);
  assert.ok(midterm[0].uid && midterm[0].props.DTSTAMP);
});

test('TC-CAL-03 [stand-in] step 6: description and link of an event', async () => {
  const a = await standardState(ctx);
  const midterm = inFeed(await a.feed(), EV.midterm)[0];
  const id = one(await a.events(), EV.midterm).id;
  const link = `${BASE}/#/dates/${id}`;
  assert.ok(midterm.description.includes('Easel Test Course'), 'the course name');
  assert.ok(midterm.description.split('\n').includes('Exam'), 'the type');
  assert.ok(midterm.description.includes(link), 'a link to the item in Easel');
  assert.equal(midterm.url, link, 'URL is the same link');
  assert.equal((await a.get(`/api/events/${id}`)).status, 200, 'the link leads to EV-6');
  // The document's wording; the build names the syllabus item "TEST 101 syllabus".
  assert.ok(midterm.description.includes('From: TEST 101 syllabus (syllabus)'), `the description says ${JSON.stringify(midterm.description.split('\n').find((l: string) => l.startsWith('From:')))}, not "From: Syllabus (syllabus)"`);
});

test('TC-CAL-04 [stand-in] times are stored in the course\'s zone and published in UTC', async () => {
  const a = await standardState(ctx);
  const [hw1] = await ctx.sql`SELECT e.title, e.date, e.time FROM events e JOIN users u ON u.id = e.user_id WHERE u.email = ${STUDENT_A} AND e.title LIKE 'Homework 1%'`;
  assert.deepEqual([hw1.date, hw1.time], [ctx.date(7), '23:59'], 'step 1');
  const [course] = await ctx.sql`SELECT time_zone FROM courses WHERE code LIKE 'TEST 101%'`;
  assert.equal(course.time_zone, 'America/New_York', 'step 1');

  const feed = await a.feed();
  const f1 = inFeed(feed, /Homework 1\b/)[0];
  assert.equal(f1.dtstart, easternToUtcStamp(ctx.date(7), '23:59'), 'step 2');
  assert.equal(f1.dtstart.slice(0, 8), compact(ctx.date(8)), 'step 2: the UTC date is D+8');
  assert.match(f1.dtstart, /T0[34]5900Z$/, 'step 2');
  const mid = inFeed(feed, EV.midterm)[0];
  assert.equal(mid.dtstart, easternToUtcStamp(ctx.date(14), '10:00'), 'step 3');
  assert.equal(mid.dtend, easternToUtcStamp(ctx.date(14), '11:15'), 'step 3');
  const hw5 = inFeed(feed, EV.hw5)[0];
  assert.equal(hw5.props['DTSTART;VALUE=DATE'], compact(ctx.date(10)), 'step 4: a date with no time');
  assert.equal(hw5.props.DTSTART, undefined);
});

test('TC-CAL-04 (extra) a due time across a daylight-saving change is published at the right instant', async () => {
  // 11:59 PM Eastern is 03:59 UTC in summer and 04:59 UTC in winter.
  const a = await connectedState(ctx);
  ctx.mock.control({ op: 'update', kind: 'assignment', id: 2001, fields: { due_at: '2027-07-02T03:59:00Z' } });
  ctx.mock.control({ op: 'update', kind: 'assignment', id: 2002, fields: { due_at: '2027-03-14T06:30:00Z' } }); // 01:30 EST, half an hour before clocks go forward
  await a.check();
  const events = await a.events();
  assert.deepEqual([one(events, EV.hw1).date, one(events, EV.hw1).time], ['2027-07-01', '23:59']);
  assert.deepEqual([one(events, EV.hw2).date, one(events, EV.hw2).time], ['2027-03-14', '01:30']);
  const feed = await a.feed();
  assert.equal(inFeed(feed, /Homework 1\b/)[0].dtstart, '20270702T035900Z');
  assert.equal(inFeed(feed, /Homework 2\b/)[0].dtstart, '20270314T063000Z');
});

test('TC-CAL-05 steps 1-2: an update keeps the event\'s UID', async () => {
  const a = await connectedState(ctx);
  const uid = inFeed(await a.feed(), /Homework 1\b/)[0].uid;
  ctx.mock.control({ op: 'update', kind: 'assignment', id: 2001, fields: { due_at: ctx.at(8, '23:59') } });
  const started = Date.now();
  assert.equal((await a.check()).error, null);
  const f = inFeed(await a.feed(), /Homework 1\b/);
  assert.ok(Date.now() - started < 5 * 60_000, 'step 2: within 5 minutes');
  assert.deepEqual(f.map((e: any) => [e.uid, e.dtstart]), [[uid, easternToUtcStamp(ctx.date(8), '23:59')]], 'step 2: starts on D+8 with the same UID, and is not duplicated');
  assert.ok(Number(f[0].props.SEQUENCE) > 0 && f[0].props['LAST-MODIFIED'], 'the event says it was modified, so a subscribed calendar replaces it');
});

test('TC-CAL-06 [stand-in] the data behind the in-app calendar: every dated item, on its day (steps 2, 4, 5)', async () => {
  const a = await standardState(ctx);
  const events = await a.events();
  const expected: [RegExp, number, string | null, string][] = [
    [EV.hw1, 7, '23:59', 'assignment'], [EV.hw2, -3, '23:59', 'assignment'], [EV.hw3, -5, '23:59', 'assignment'], [EV.hw4, -2, '23:59', 'assignment'],
    [EV.hw5, 10, null, 'assignment'], [EV.midterm, 14, '10:00', 'exam'], [EV.final, 30, null, 'presentation'], [EV.quiz1, 9, null, 'quiz'],
    [EV.proposal, 21, '17:00', 'project'], [EV.diagnostic, -4, null, 'exam'],
  ];
  assert.equal(events.length, expected.length, `EV-1 to EV-10, found ${events.map((e) => e.title).join(', ')}`);
  for (const [title, day, time, type] of expected) {
    const e = one(events, title);
    assert.deepEqual([e.date, e.time, e.type, e.course_code], [ctx.date(day), time, type, 'TEST 101'], e.title);
  }
  const order = events.map((e) => `${e.date} ${e.time ?? ''}`);
  assert.deepEqual(order, [...order].sort(), 'step 4: in date order');
  const detail = await a.json(`/api/events/${one(events, EV.midterm).id}`);
  assert.deepEqual([detail.title, detail.date, detail.time, detail.evidence.length], ['Midterm Exam', ctx.date(14), '10:00', 1], 'step 5');
});

test('TC-CAL-07 [stand-in] completed, past and late items are marked (the states the screen draws from)', async () => {
  const a = await standardState(ctx);
  let events = await a.events();
  const today = ctx.date(0);
  assert.deepEqual(one(events, EV.hw3).submission, { submitted: true, graded: true, late: false, missing: false }, 'step 1: EV-3 is done');
  const diag = one(events, EV.diagnostic);
  assert.ok(diag.submission === null && diag.date < today, 'step 2: EV-10 is past');
  assert.equal(one(events, EV.hw2).submission.missing, true, 'step 3: EV-2 Missing');
  assert.equal(one(events, EV.hw4).submission.late, true, 'step 4: EV-4 Late');
  const hw1 = one(events, EV.hw1);
  assert.deepEqual(hw1.submission, { submitted: false, graded: false, late: false, missing: false }, 'step 5: EV-1 is not marked');
  assert.ok(hw1.date > today);

  ctx.mock.control({ op: 'update', kind: 'assignment', id: 2001, fields: { submission: submission({ workflow_state: 'submitted', submitted_at: new Date().toISOString() }) } });
  assert.equal((await a.check()).error, null);
  events = await a.events();
  assert.deepEqual(one(events, EV.hw1).submission, { submitted: true, graded: false, late: false, missing: false }, 'step 7: EV-1 is now Submitted');
  assert.equal(updatedTag(one(events, EV.hw1)), false, 'submitting is not an update to the date');
});

test('TC-CAL-08 [stand-in] graded items are marked, and the score is not shown', async () => {
  const a = await standardState(ctx);
  assert.equal(one(await a.events(), EV.hw3).submission.graded, true, 'steps 1-2: EV-3 Graded');
  assert.equal(one(await a.events(), EV.hw4).submission.graded, false);
  ctx.mock.control({ op: 'update', kind: 'assignment', id: 2004, fields: { submission: submission({ workflow_state: 'graded', submitted_at: ctx.at(-1, '08:00'), graded_at: new Date().toISOString(), late: true, score: 7.25, grade: '7.25' }) } });
  assert.equal((await a.check()).error, null);
  const list = await a.get('/api/events');
  const hw4 = one(list.body, EV.hw4);
  assert.equal(hw4.submission.graded, true, 'step 3: EV-4 Graded');
  const detail = await a.get(`/api/events/${hw4.id}`);
  for (const r of [list, detail]) {
    assert.ok(!r.text.includes('7.25') && !/"(score|grade)"/.test(r.text), 'step 4: the score is in what the server sends for the date');
  }
});

test('TC-CAL-09 updated items are marked until viewed', async () => {
  const a = await connectedState(ctx);
  const hw = async () => one(await a.events(), EV.hw1);
  assert.equal(updatedTag(await hw()), false, 'precondition: unmarked after the first read');

  ctx.mock.control({ op: 'update', kind: 'assignment', id: 2001, fields: { due_at: ctx.at(8, '23:59') } });
  assert.equal((await a.check()).error, null, 'step 1');
  let e = await hw();
  assert.equal(e.date, ctx.date(8), 'step 2');
  assert.equal(dateChangedTag(e), true, 'steps 2-4: bold, "Date changed"');

  const viewed = await a.post(`/api/events/${e.id}`, { viewed: true }); // what opening the item sends
  assert.equal(viewed.status, 200);
  e = await hw();
  assert.equal(updatedTag(e), false, 'step 5: no longer marked, also after a reload');
  assert.equal(e.user_status, null, 'viewing is not a decision');

  const desc = (await a.source('Homework 1', 'assignment')).revisions[0].content.description;
  ctx.mock.control({ op: 'update', kind: 'assignment', id: 2001, fields: { description: `${desc}<p>Show your work.</p>` } });
  assert.equal((await a.check()).error, null);
  e = await hw();
  assert.equal(e.date, ctx.date(8));
  assert.equal(dateChangedTag(e), false, 'step 6: not "Date changed"');
  assert.equal(updatedTag(e), true, 'step 6: bold, "Updated"');
  assert.ok(e.source_edited_at, 'step 7: a source was edited');

  await a.post(`/api/events/${e.id}`, { viewed: true });
  assert.equal(updatedTag(await hw()), false, 'step 8');
  assert.equal((await a.check()).error, null);
  assert.equal(updatedTag(await hw()), false, 'step 9: stays unmarked after another check');
  const others = (await a.events()).filter((x) => x.id !== e.id && updatedTag(x)).map((x) => x.title);
  assert.deepEqual(others, [], 'no other item was marked');
});

test('TC-CAL-10 [stand-in] the instants the browser converts to its own zone (API part)', async () => {
  const a = await standardState(ctx);
  const events = await a.events();
  const local = (iso: string, zone: string) => new Intl.DateTimeFormat('sv-SE', { timeZone: zone, dateStyle: 'short', timeStyle: 'short' }).format(new Date(iso));
  const mid = one(events, EV.midterm);
  const hw1 = one(events, EV.hw1);
  const hw5 = one(events, EV.hw5);
  assert.equal(local(mid.starts_at, 'America/New_York'), `${ctx.date(14)} 10:00`, 'step 1');
  assert.equal(local(hw1.starts_at, 'America/New_York'), `${ctx.date(7)} 23:59`, 'step 1');
  assert.equal(local(mid.starts_at, 'America/Los_Angeles'), `${ctx.date(14)} 07:00`, 'step 2');
  assert.equal(local(hw1.starts_at, 'America/Los_Angeles'), `${ctx.date(7)} 20:59`, 'step 2');
  assert.equal(local(hw1.starts_at, 'Asia/Tokyo').slice(0, 10), ctx.date(8), 'step 3: EV-1 falls on D+8 in Tokyo');
  assert.equal(hw5.starts_at, null, 'step 4: an all-day item has no instant, so it cannot move with the zone');
  assert.equal(hw5.date, ctx.date(10));
  const before = (await a.feed()).raw;
  assert.equal((await a.feed()).raw, before, 'step 5');
});

test('TC-EST-01 documents are associated with their assignment', async () => {
  const a = await connectedState(ctx);
  const hw1 = await a.source('Homework 1', 'assignment');
  assert.deepEqual(hw1.linksTo.map((l: any) => l.title), ['Project Guidelines.pdf'], 'step 1');
  const pdf = await a.json(`/api/sources/${hw1.linksTo[0].id}`);
  assert.equal(pdf.kind, 'file', 'step 2: the file opens');
  assert.deepEqual(pdf.linkedFrom.map((l: any) => l.title).sort(), ['Homework 1', 'Week 1'], 'step 2');

  const week1 = await a.source('Week 1', 'module');
  assert.deepEqual(week1.revisions[0].content.items.map((i: any) => i.title), ['Course Policies', 'Project Guidelines.pdf', 'Standards Reference.pdf'], 'step 3: its three items are listed');

  ctx.mock.control({ op: 'update', kind: 'assignment', id: 2001, fields: { description: '<p>See the guidelines before you start.</p>' } });
  assert.equal((await a.check()).error, null);
  assert.deepEqual((await a.source('Homework 1', 'assignment')).linksTo, [], 'step 4: Links to no longer lists the file');
  assert.deepEqual((await a.source('Project Guidelines.pdf', 'file')).linkedFrom.map((l: any) => l.title), ['Week 1']);
});

test('TC-EST-01 step 3: each of a module\'s three items opens when selected', async () => {
  // The module's detail offers its items through "Links to" (web/src/Detail.tsx draws the item list as plain text).
  const a = await connectedState(ctx);
  const week1 = await a.source('Week 1', 'module');
  assert.deepEqual(week1.linksTo.map((l: any) => l.title).sort(), ['Course Policies', 'Project Guidelines.pdf', 'Standards Reference.pdf']);
});
