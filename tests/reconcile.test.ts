// Section 8.4, Reconciliation of sources.
//
// Every case here runs with "[stand-in]" model output (see helpers.ts): what the model would
// return for each new announcement is written into the test database's extraction_cache, and
// Easel applies it through its normal cached-answer path. Reconciliation itself (src/reconcile.ts)
// is the app's own code, driven by "Check Canvas now".

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { checkWithStandIn, compact, dateChangedTag, easternToUtcStamp, EV, find, one, postAnnouncement, shownOnDates, standardState, suite, toReview, updatedTag } from './helpers.ts';

const ctx = suite();

const inFeed = (feed: { events: any[] }, title: RegExp) => feed.events.filter((e) => title.test(e.summary));

test('TC-REC-01 [stand-in] the same deadline stated twice is one item', async () => {
  const a = await standardState(ctx);
  const sentence = `Reminder: Homework 1 is due ${ctx.plain(7)}.`;
  await postAnnouncement(ctx, a, 'Reminder', sentence, [{ title: 'Homework 1', date: ctx.date(7) }]);

  const events = await a.events();
  const hw1 = one(events, /homework 1\b/i);
  assert.equal(hw1.date, ctx.date(7), 'step 2: exactly one Homework 1, on D+7');
  const detail = await a.json(`/api/events/${hw1.id}`);
  assert.equal(detail.evidence.length, 2, 'step 3: two entries');
  const canvas = detail.evidence.find((v: any) => v.from_canvas);
  const reminder = detail.evidence.find((v: any) => !v.from_canvas);
  assert.equal(canvas.source_kind, 'assignment');
  assert.equal(canvas.source_title, 'Homework 1');
  assert.equal(canvas.quote, 'Due date set on the assignment in Canvas');
  assert.equal(reminder.source_title, 'Reminder');
  assert.equal(reminder.quote, sentence);
  assert.equal(inFeed(await a.feed(), /Homework 1\b/).length, 1, 'step 4');
  assert.equal(events.length, 10, 'no other item was created');
  assert.equal(hw1.needs_review, false);
});

test('TC-REC-02 [stand-in] different items on the same day stay separate', async () => {
  const a = await standardState(ctx);
  await postAnnouncement(ctx, a, 'Two things', `Homework 6 is due ${ctx.plain(7)}. There is an exam review session on ${ctx.plain(14)} at 6:00 PM.`, [
    { title: 'Homework 6', date: ctx.date(7) },
    { title: 'Exam review session', type: 'review_session', date: ctx.date(14), time: '18:00', quoteHas: 'review session' },
  ]);
  const events = await a.events();
  const d7 = events.filter((e) => e.date === ctx.date(7)).map((e) => e.title).sort();
  assert.deepEqual(d7, ['Homework 1', 'Homework 6'], 'step 2');
  const d14 = events.filter((e) => e.date === ctx.date(14)).map((e) => [e.title, e.time]).sort();
  assert.deepEqual(d14, [['Exam review session', '18:00'], ['Midterm Exam', '10:00']], 'step 3');
  const midterm = await a.json(`/api/events/${one(events, EV.midterm).id}`);
  assert.deepEqual(midterm.evidence.map((v: any) => v.source_kind), ['syllabus'], 'step 4');
  assert.deepEqual(toReview(events).map((e) => e.title), ['Final project presentations'], 'nothing new needs review');
});

test('TC-REC-03 [stand-in] an announced change of date moves the item', async () => {
  const a = await standardState(ctx);
  const uid = inFeed(await a.feed(), EV.midterm)[0].uid;
  await postAnnouncement(ctx, a, 'Midterm moved', `The midterm exam has been moved to ${ctx.plain(16)} at 10:00 AM.`, [
    { title: 'Midterm Exam', type: 'exam', date: ctx.date(16), time: '10:00', priority: 'high', changes_earlier_date: true, quoteHas: 'midterm exam' },
  ]);

  const events = await a.events();
  const midterm = one(events, EV.midterm);
  assert.deepEqual([midterm.date, midterm.time], [ctx.date(16), '10:00'], 'step 2: one Midterm Exam, on D+16 at 10:00');
  assert.equal(dateChangedTag(midterm), true, 'step 2: bold, tagged "Date changed"');
  assert.equal(midterm.conflict, true, 'step 3: sources give different dates');
  assert.equal(midterm.canvas_dated, false, 'step 3: showing the most recent one, not a Canvas date');

  const detail = await a.json(`/api/events/${midterm.id}`);
  assert.equal(detail.evidence.length, 2, 'step 4: two entries');
  const moved = detail.evidence.find((v: any) => v.source_title === 'Midterm moved');
  const syllabus = detail.evidence.find((v: any) => v.source_kind === 'syllabus');
  assert.equal(moved.changes_earlier_date, true, 'step 4: "Announces a change"');
  assert.equal(syllabus.date, ctx.date(14), 'step 4: the syllabus entry has a different date');
  assert.notEqual(syllabus.date, detail.date);

  assert.ok(toReview(events).some((e) => e.id === midterm.id), 'step 5: listed in To review');
  assert.equal(detail.on_calendar, false, 'step 6: not on your calendar until you confirm it');
  assert.equal(inFeed(await a.feed(), EV.midterm).length, 0, 'step 6: no Midterm Exam in the feed, on either date');

  const confirmed = await a.post(`/api/events/${midterm.id}`, { status: 'confirmed' });
  assert.equal(confirmed.status, 200);
  assert.ok(!toReview(await a.events()).some((e) => e.id === midterm.id), 'step 7: leaves To review');
  const f = inFeed(await a.feed(), EV.midterm);
  assert.equal(f.length, 1, 'step 7: one Midterm Exam event');
  assert.equal(f[0].uid, uid, 'step 7: with the noted UID');
  assert.equal(f[0].dtstart, easternToUtcStamp(ctx.date(16), '10:00'), 'step 7: on D+16');

  // Another check must not undo any of this.
  assert.equal((await a.check()).error, null);
  const again = one(await a.events(), EV.midterm);
  assert.deepEqual([again.id, again.date, again.user_status], [midterm.id, ctx.date(16), 'confirmed']);
});

test('TC-REC-04 [stand-in] a due date changed in Canvas moves the item', async () => {
  const a = await standardState(ctx);
  const uid = inFeed(await a.feed(), /Homework 1\b/)[0].uid;
  ctx.mock.control({ op: 'update', kind: 'assignment', id: 2001, fields: { due_at: ctx.at(8, '23:59') } });
  assert.equal((await a.check()).error, null, 'step 1');

  const events = await a.events();
  const hw1 = one(events, EV.hw1);
  assert.deepEqual([hw1.date, hw1.time], [ctx.date(8), '23:59'], 'step 2: one Homework 1, on D+8');
  const f = inFeed(await a.feed(), /Homework 1\b/);
  assert.equal(f.length, 1, 'step 3');
  assert.equal(f[0].uid, uid, 'step 3: the noted UID');
  assert.equal(f[0].dtstart, easternToUtcStamp(ctx.date(8), '23:59'), 'step 3: 11:59 PM Eastern on D+8');
  assert.ok(!toReview(events).some((e) => e.id === hw1.id), 'step 4: needs no confirmation');
  assert.equal(hw1.confidence, 'canvas');
});

test('TC-REC-05 [stand-in] a document that contradicts Canvas is flagged, and Canvas wins', async () => {
  const a = await standardState(ctx);
  const uid = inFeed(await a.feed(), /Homework 1\b/)[0].uid;
  await postAnnouncement(ctx, a, 'Homework note', `Homework 1 is due ${ctx.plain(6)}.`, [{ title: 'Homework 1', date: ctx.date(6) }]);

  const events = await a.events();
  const hw1 = one(events, /homework 1\b/i);
  assert.equal(hw1.date, ctx.date(7), 'step 2: one Homework 1, still on D+7');
  assert.ok(toReview(events).some((e) => e.id === hw1.id), 'step 3: listed in To review');
  assert.equal(hw1.conflict, true, 'step 3: "Sources disagree"');
  assert.equal(hw1.canvas_dated, true, 'step 4: showing the date set in Canvas');
  const detail = await a.json(`/api/events/${hw1.id}`);
  const note = detail.evidence.find((v: any) => v.source_title === 'Homework note');
  assert.ok(note, 'step 4: the announcement is listed as a source');
  assert.equal(note.date, ctx.date(6), 'step 4: its entry says D+6');
  assert.equal(detail.on_calendar, true, 'step 5: On your calendar');
  let f = inFeed(await a.feed(), /Homework 1\b/);
  assert.equal(f.length, 1, 'step 5');
  assert.equal(f[0].dtstart, easternToUtcStamp(ctx.date(7), '23:59'), 'step 5: still on D+7');
  assert.match(f[0].description, /Sources disagree about this date\./, 'step 5');

  await a.post(`/api/events/${hw1.id}`, { status: 'confirmed' });
  assert.ok(!toReview(await a.events()).some((e) => e.id === hw1.id), 'step 6: leaves To review');
  f = inFeed(await a.feed(), /Homework 1\b/);
  assert.deepEqual(f.map((e: any) => [e.uid, e.dtstart]), [[uid, easternToUtcStamp(ctx.date(7), '23:59')]], 'step 6: in the feed on D+7 with the UID it had before');
});

test('TC-REC-06 [stand-in] checking again changes nothing', async () => {
  const a = await standardState(ctx);
  const before = await a.feed();
  assert.equal(before.events.length, 9, 'precondition: EV-1 to EV-6 and EV-8 to EV-10 are in the feed');
  assert.equal((await a.check()).error, null);
  assert.equal((await a.check()).error, null, 'step 1');
  const after = await a.feed();
  const key = (f: typeof before) => f.events.map((e) => [e.uid, e.summary, e.dtstart]).sort();
  assert.deepEqual(key(after), key(before), 'step 2: same UIDs, each with the same SUMMARY and DTSTART');
  const events = await a.events();
  assert.deepEqual(events.filter(dateChangedTag).map((e) => e.title), [], 'step 3: no item is tagged "Date changed"');
  assert.deepEqual(events.filter(updatedTag).map((e) => e.title), [], 'no item is tagged "Updated" either');
});

test('TC-REC-06 (extra) [stand-in] the feed is byte-for-byte the same after checking again', async () => {
  // Calendar apps treat a new SEQUENCE or LAST-MODIFIED as an edit, so an unchanged course should give an unchanged file.
  const a = await standardState(ctx);
  const before = (await a.feed()).raw;
  await a.check();
  await a.check();
  assert.equal((await a.feed()).raw, before);
});

test('TC-REC-07 [stand-in] similar notices on different days are separate items', async () => {
  const a = await standardState(ctx);
  ctx.mock.control({ op: 'add', kind: 'announcement', fields: { title: 'No class', message: `<p>Class is cancelled on ${ctx.plain(8)}.</p>` } });
  ctx.mock.control({ op: 'add', kind: 'announcement', fields: { title: 'No class again', message: `<p>Class is cancelled on ${ctx.plain(11)}.</p>` } });
  await checkWithStandIn(ctx, a, {
    'No class': [{ title: 'Class cancelled', type: 'schedule_change', date: ctx.date(8), priority: 'low', quoteHas: 'cancelled' }],
    'No class again': [{ title: 'Class cancelled', type: 'schedule_change', date: ctx.date(11), priority: 'low', quoteHas: 'cancelled' }],
  });
  const events = await a.events();
  const cancelled = find(shownOnDates(events), /cancel/i);
  assert.deepEqual(cancelled.map((e) => e.date).sort(), [ctx.date(8), ctx.date(11)].sort(), 'step 2: one on D+8 and another on D+11');
  for (const e of cancelled) {
    assert.equal(e.sources, 1, 'step 3: each lists one source');
    assert.equal(dateChangedTag(e), false, 'step 3: not "Date changed"');
    assert.equal(e.conflict, false, 'step 3: not "Sources disagree"');
    assert.equal(e.needs_review, false);
  }
  assert.equal(find((await a.feed()).events.map((e) => ({ title: e.summary })), /cancel/i).length, 2);
});

test('TC-REC (extra) [stand-in] a rejected item stays rejected when its source is restated', async () => {
  // SI-4.2 / Extract.Scan.Check: the student's decision belongs to the item, not to one statement of it.
  const a = await standardState(ctx);
  const quiz = one(await a.events(), EV.quiz1);
  await a.post(`/api/events/${quiz.id}`, { status: 'rejected' });
  await postAnnouncement(ctx, a, 'Quiz reminder', `Reminder: Quiz 1 is on ${ctx.plain(9)}.`, [{ title: 'Quiz 1', type: 'quiz', date: ctx.date(9) }]);
  const hits = find(await a.events(), EV.quiz1);
  assert.equal(hits.length, 1, 'the reminder joined the existing item');
  assert.equal(hits[0].user_status, 'rejected');
  assert.equal(inFeed(await a.feed(), EV.quiz1).length, 0);
  assert.equal(compact(hits[0].date), compact(ctx.date(9)));
});
