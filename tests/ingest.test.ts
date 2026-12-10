// Section 8.2, Ingestion. No model is needed for any of these: they are about copying Canvas
// and recording what changed. "As Teacher" steps are control operations on the Canvas mock.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { htmlToText } from '../src/extract.ts';
import { checkWithStandIn, connectedState, one, reset, signIn, sleep, STUDENT_A, suite, TOKEN_A, userId } from './helpers.ts';

const ctx = suite();

const message = (rev: any) => rev.content.message as string;

test('TC-ING-01 first read of a course', async () => {
  const a = await connectedState(ctx);
  const course = await a.course();
  assert.deepEqual(course.counts, { assignment: 5, announcement: 2, file: 3, page: 1, module: 1, syllabus: 1 }, 'step 1');

  const hw1 = await a.source('Homework 1', 'assignment');
  assert.match(hw1.revisions[0].content.description, /See the <a [^>]*>Project Guidelines\.pdf<\/a> before you start\./, 'step 2: description as in Canvas');
  assert.deepEqual(hw1.linksTo.map((l: any) => l.title), ['Project Guidelines.pdf'], 'step 2: Links to');

  const pdf = await a.source('Project Guidelines.pdf', 'file');
  const pdfRes = await fetch(`http://localhost:4327/api/blobs/${pdf.revisions[0].blob_sha}`, { headers: { cookie: `easel_session=${a.cookie}` } });
  assert.equal(pdfRes.status, 200, 'step 3');
  assert.equal(pdfRes.headers.get('content-type'), 'application/pdf');
  assert.match(pdfRes.headers.get('content-disposition') ?? '', /^inline/);
  assert.equal(Buffer.from(await pdfRes.arrayBuffer()).subarray(0, 5).toString('latin1'), '%PDF-');

  const png = await a.source('diagram.png', 'file');
  const pngRes = await fetch(`http://localhost:4327/api/blobs/${png.revisions[0].blob_sha}`, { headers: { cookie: `easel_session=${a.cookie}` } });
  assert.equal(pngRes.status, 200, 'step 4');
  assert.equal(pngRes.headers.get('content-type'), 'image/png');
  assert.equal(Buffer.from(await pngRes.arrayBuffer()).subarray(1, 4).toString('latin1'), 'PNG');

  const syllabus = await a.source(/syllabus/i, 'syllabus');
  const body: string = syllabus.revisions[0].content.body;
  for (const sentence of [
    `Midterm Exam: ${ctx.long(14)}, 10:00 to 11:15 AM.`,
    `Homework 5 is due ${ctx.plain(10)}.`,
    `Final project presentations are tentatively ${ctx.plain(30)}, subject to change.`,
    `Diagnostic exam: ${ctx.plain(-4)}, in class.`,
  ]) assert.ok(body.includes(sentence), `step 5: syllabus lacks "${sentence}"`);

  // Step 6 (search) filters in the browser; the data it filters is the list checked here.
  const all = await a.sources();
  assert.deepEqual(all.filter((s) => /quiz/i.test(s.title)).map((s) => `${s.kind}:${s.title}`), ['announcement:Quiz 1'], 'step 6');

  assert.deepEqual(await a.json('/api/changes'), [], 'step 7: nothing from the first read is a change');
  assert.ok(all.every((s) => s.revisions === 1 && !s.deleted_at));
});

test('TC-ING-01 (extra) the first read asks Canvas only with this student\'s token', async () => {
  await connectedState(ctx);
  const log: { path: string; token: string | null }[] = ctx.mock.control({ op: 'requests' });
  assert.ok(log.length > 0);
  assert.ok(log.every((r) => r.token === TOKEN_A), 'a request carried another token');
});

test('TC-ING-02 a new item appears without any action (interval shortened to 3 seconds)', async () => {
  // The document runs this at 2 and at 60 minutes. Here the same timer is run at 0.05 minutes.
  await ctx.restartServer({ EASEL_SYNC_MINUTES: '0.05' });
  try {
    const a = await connectedState(ctx);
    const before = (await a.json('/api/sync')).last.id;
    ctx.mock.control({ op: 'add', kind: 'announcement', fields: { title: 'Room change', message: `<p>Class on ${ctx.plain(6)} meets in Room 204.</p>` } });
    let status: any;
    for (let i = 0; i < 100; i++) {
      status = await a.json('/api/sync'); // reading the status is not "Check Canvas now"
      if (!status.running && status.last.id !== before && (await a.sources()).some((s) => s.title === 'Room change')) break;
      await sleep(200);
    }
    assert.notEqual(status.last.id, before, 'step 2: no automatic check ran');
    const changes = await a.json('/api/changes');
    assert.deepEqual(changes.map((c: any) => [c.title, c.type]), [['Room change', 'added']], 'step 3');
    const item = await a.source('Room change', 'announcement');
    assert.match(message(item.revisions[0]), /meets in Room 204/, 'step 4');
  } finally {
    await ctx.restartServer();
  }
});

test('TC-ING-03 an edited item is shown with its change', async () => {
  const a = await connectedState(ctx);
  const countBefore = (await a.json('/api/changes')).length;
  ctx.mock.control({ op: 'update', kind: 'announcement', id: 3002, fields: { message: '<p>Welcome to the course. Please read the syllabus before Friday.</p>' } });
  const s = await a.check();
  assert.equal(s.error, null, 'step 1');

  const changes = await a.json('/api/changes');
  assert.equal(changes.length, countBefore + 1, 'step 2: the count went up by 1');
  assert.deepEqual([changes[0].title, changes[0].type], ['Welcome', 'changed'], 'step 2: listed as Edited');

  const item = await a.source('Welcome', 'announcement');
  assert.equal(item.revisions.length, 2, 'step 4: two history entries');
  assert.match(message(item.revisions[0]), /before Friday/, 'step 3: the new text is shown');
  assert.doesNotMatch(message(item.revisions[1]), /before Friday/, 'step 4: "before Friday" is new in the edited entry');
  assert.ok(item.revisions[0].fetched_at > item.revisions[1].fetched_at);
  assert.equal(item.first_seen_at <= item.revisions[1].fetched_at, true);

  const row = (await a.sources()).find((x) => x.title === 'Welcome');
  assert.equal(row.revisions, 2, 'step 5: the list row is tagged Edited');
  assert.equal(row.deleted_at, null);
});

test('TC-ING-04 change history across several edits', async () => {
  const a = await connectedState(ctx);
  const edit = async (fields: Record<string, string>) => {
    ctx.mock.control({ op: 'update', kind: 'announcement', id: 3002, fields });
    assert.equal((await a.check()).error, null);
  };
  await edit({ message: '<p>Welcome to the course. Please read the syllabus before Friday.</p>' });
  await edit({ message: '<p>Welcome to the course. Please read the syllabus before Monday.</p>' });
  await edit({ title: 'Welcome to TEST 101' });

  const item = await a.source('Welcome to TEST 101', 'announcement');
  assert.equal(item.revisions.length, 4, 'step 2: four entries');
  const ids = item.revisions.map((r: any) => r.id);
  assert.deepEqual(ids, [...ids].sort((x, y) => y - x), 'step 2: newest first');
  assert.match(message(item.revisions[1]), /before Monday/, 'step 3');
  assert.match(message(item.revisions[2]), /before Friday/, 'step 3');
  assert.equal(item.revisions[0].content.title, 'Welcome to TEST 101', 'step 4');
  assert.equal(item.revisions[1].content.title, 'Welcome', 'step 4');
  assert.equal((await a.sources()).filter((s) => s.kind === 'announcement').length, 2, 'a renamed item is still one item');
});

test('TC-ING-05 an unchanged course records no changes', async () => {
  const a = await connectedState(ctx);
  const before = (await a.json('/api/changes')).length;
  assert.equal((await a.check()).error, null, 'step 2');
  assert.equal((await a.json('/api/changes')).length, before, 'step 3');

  // Step 4: the student submits Homework 1.
  ctx.mock.control({ op: 'update', kind: 'assignment', id: 2001, fields: { submission: { workflow_state: 'submitted', submitted_at: new Date().toISOString(), graded_at: null, score: null, grade: null, late: false, missing: false, excused: false } } });
  assert.equal((await a.check()).error, null);
  assert.equal((await a.json('/api/changes')).length, before, 'step 4: a submission is not a change to the course');
  const hw1 = await a.source('Homework 1', 'assignment');
  assert.equal(hw1.revisions.length, 1);
  assert.equal(hw1.state.submission.workflow_state, 'submitted', 'the submission itself was read');
  assert.ok((await a.sources()).every((s) => s.revisions === 1));
});

test('TC-ING-06 a deleted item is marked removed and stays viewable', async () => {
  const a = await connectedState(ctx);
  ctx.mock.control({ op: 'delete', kind: 'announcement', id: 3001 });
  assert.equal((await a.check()).error, null, 'step 1');

  const changes = await a.json('/api/changes');
  assert.deepEqual(changes.map((c: any) => [c.title, c.type]), [['Quiz 1', 'removed']], 'step 2');
  const row = (await a.sources()).find((s) => s.title === 'Quiz 1');
  assert.ok(row, 'step 3: still listed');
  assert.ok(row.deleted_at, 'step 3: tagged Removed');
  const item = await a.json(`/api/sources/${row.id}`);
  assert.ok(item.deleted_at, 'step 4: the notice has a date and time');
  assert.match(message(item.revisions[0]), /Quiz 1 will be held in class on/, 'step 4: the original text is shown');

  // Checking again must not record the removal a second time, or bring the item back.
  assert.equal((await a.check()).error, null);
  assert.equal((await a.json('/api/changes')).length, 1);
  assert.equal((await a.json(`/api/sources/${row.id}`)).deleted_at, item.deleted_at);
});

test('TC-ING-07 a deleted file stays viewable', async () => {
  const a = await connectedState(ctx);
  const before = await a.source('Project Guidelines.pdf', 'file');
  ctx.mock.control({ op: 'delete', kind: 'file', id: 4001 });
  assert.equal((await a.check()).error, null, 'step 1');
  const after = await a.json(`/api/sources/${before.id}`);
  assert.ok(after.deleted_at, 'step 2: the Removed from Canvas notice');
  const res = await a.get(`/api/blobs/${after.revisions[0].blob_sha}`);
  assert.equal(res.status, 200, 'step 2: the stored copy is still served');
  assert.ok(res.text.startsWith('%PDF-'));
  assert.ok((await a.json('/api/changes')).some((c: any) => c.title === 'Project Guidelines.pdf' && c.type === 'removed'));
});

test('TC-ING-08 files are found through links when the file list is closed', async () => {
  const a = await connectedState(ctx); // the mock refuses the Files listing (403) and the Pages listing (404)
  const log: { path: string }[] = ctx.mock.control({ op: 'requests' });
  assert.ok(log.some((r) => /\/courses\/1001\/files\?/.test(r.path)), 'precondition: Easel tried the closed file listing');
  assert.equal((await a.json('/api/sync')).error, null, 'step 1');
  const course = await a.course();
  assert.equal(course.counts.file, 3, 'step 2');
  assert.equal(course.counts.page, 1, 'step 2');
  const pdf = await a.source('Project Guidelines.pdf', 'file');
  assert.deepEqual(pdf.linkedFrom.map((l: any) => l.title).sort(), ['Homework 1', 'Week 1'], 'step 3');
  const png = await a.source('diagram.png', 'file');
  assert.deepEqual(png.linkedFrom.map((l: any) => l.title), ['Course Policies'], 'step 4');
});

test('TC-ING-09 files that cannot be stored are explained (a fixture file is turned into intro.mp4 before the first read)', async () => {
  // The mock cannot add a file, so FX-F2 is renamed and given a video type before Easel first sees it.
  await reset(ctx);
  ctx.mock.control({ op: 'update', kind: 'file', id: 4002, fields: { display_name: 'intro.mp4', 'content-type': 'video/mp4' } });
  const a = await signIn(STUDENT_A);
  assert.equal((await a.connectCanvas()).error, null, 'step 1');
  const item = await a.source('intro.mp4', 'file');
  assert.equal(item.state.skipped, 'media', 'step 2: the reason shown is "it is audio or video"');
  assert.equal(item.revisions[0].blob_sha, null, 'no copy is stored');
  const log: { path: string }[] = ctx.mock.control({ op: 'requests' });
  assert.ok(!log.some((r) => r.path.startsWith('/files/4002/download')));
});

test('TC-ING-10 switch a course off and on', async () => {
  const a = await connectedState(ctx);
  const course = await a.course();
  const before = await a.events();
  assert.equal(before.length, 4);
  // One date the student has confirmed: it must leave with the rest, and come back confirmed.
  const confirmed = before[0];
  assert.equal((await a.post(`/api/events/${confirmed.id}`, { status: 'confirmed' })).status, 200);
  assert.ok((await a.feed()).events.length > 0, 'precondition: the feed has the course\'s dates');

  const off = await a.post(`/api/courses/${course.id}`, { enabled: false });
  assert.equal(off.status, 200);
  assert.equal(off.body.find((c: any) => c.id === course.id).enabled, false, 'step 1');
  assert.deepEqual(await a.events(), [], 'step 1: its dates leave Dates at once, the confirmed one included');
  assert.equal((await a.feed()).events.length, 0, 'step 1: and the calendar feed');
  assert.equal((await a.get(`/api/events/${confirmed.id}`)).status, 404);

  ctx.mock.control({ op: 'add', kind: 'announcement', fields: { title: 'While off', message: '<p>No dates here.</p>' } });
  assert.equal((await a.check()).error, null, 'step 2');
  assert.ok(!(await a.json('/api/changes')).some((c: any) => c.title === 'While off'), 'step 2');
  assert.ok(!(await a.sources()).some((s) => s.title === 'While off'), 'a switched-off course is not read');
  assert.deepEqual(await a.events(), [], 'dates of a switched-off course are not shown');
  assert.equal((await a.feed()).events.length, 0, 'step 4: nor are they in the feed after a check');
  assert.equal((await ctx.sql`SELECT 1 FROM events`).length, 4, 'nothing was deleted (Ingest.Course.Retain)');

  await a.post(`/api/courses/${course.id}`, { enabled: true });
  const back = await a.events();
  assert.deepEqual(back.map((e) => e.id).sort(), before.map((e) => e.id).sort(), 'step 3: the same dates are back as soon as it is switched on');
  assert.equal(back.find((e) => e.id === confirmed.id).user_status, 'confirmed', 'the student\'s decision was kept');
  assert.ok(back.every((e) => e.sources > 0), 'each still lists its sources');
  assert.ok((await a.feed()).events.length > 0, 'and they are in the feed again');

  assert.equal((await a.check()).error, null, 'step 3');
  assert.equal((await a.course()).enabled, true);
  assert.ok((await a.sources()).some((s) => s.title === 'While off' && s.kind === 'announcement'), 'step 3');
  assert.equal((await a.events()).length, 4, 'the dates are still there after the next check');
});

test('TC-ING-11 a rejected Canvas token is reported (steps 1-3)', async () => {
  const a = await connectedState(ctx);
  const eventsBefore = (await a.events()).map((e) => e.id);
  ctx.mock.control({ op: 'revoke', token: TOKEN_A });
  const s = await a.check();
  const expected = 'Canvas no longer accepts your access token. Add a new one in Settings.';
  assert.equal(s.error, expected, 'step 1');
  assert.equal((await a.json('/api/me')).canvas_error, expected, 'step 2');
  assert.deepEqual((await a.events()).map((e) => e.id), eventsBefore, 'step 3');
  assert.ok((await a.sources()).every((x) => !x.deleted_at), 'nothing is marked removed because the token failed');

  // Entering a working token again clears the message.
  ctx.mock.control({ op: 'restore', token: TOKEN_A });
  assert.equal((await a.connectCanvas()).error, null);
  assert.equal((await a.json('/api/me')).canvas_error, null);
});

test('TC-ING-11 step 4: an e-mail says Canvas rejected the token (not built)', { todo: 'not built: Easel sends no e-mail (CI-3)' }, () => {
  assert.fail('Easel has no e-mail sending');
});

test('TC-ING (extra) a Canvas outage is retried, and one that lasts is reported without losing anything', async () => {
  const a = await connectedState(ctx);
  ctx.mock.control({ op: 'fail', status: 503, times: 2 });
  assert.equal((await a.check()).error, null, 'two 503s are retried');
  assert.deepEqual(await a.json('/api/changes'), []);

  ctx.mock.control({ op: 'fail', status: 500, times: 4 });
  const s = await a.check();
  assert.ok(s.error, 'a lasting outage is reported');
  assert.ok((await a.sources()).every((x) => !x.deleted_at), 'nothing is marked removed because Canvas was down');
  assert.equal((await a.events()).length, 4);
  assert.equal((await a.json('/api/me')).canvas_error, null, 'an outage is not reported as a rejected token');
  assert.equal(await userId(ctx, STUDENT_A) > 0, true);
});

test('(extra) [stand-in] a post with a character number that is not a character does not stop the check', async () => {
  // The conversion itself: real character numbers become characters, impossible ones stay as written.
  assert.equal(htmlToText('<p>A &#38; B &#8212; C &#99999999; D &#0; E &#1114112; F</p>'), 'A & B \u2014 C &#99999999; D &#0; E &#1114112; F');

  const a = await connectedState(ctx);
  ctx.mock.control({ op: 'add', kind: 'announcement', fields: { title: 'Odd characters', message: `<p>Quiz 2 &#99999999; is on ${ctx.plain(12)}.</p>` } });
  ctx.mock.control({ op: 'add', kind: 'announcement', fields: { title: 'Ordinary', message: `<p>Quiz 3 is on ${ctx.plain(13)}.</p>` } });
  await checkWithStandIn(ctx, a, { 'Odd characters': [{ title: 'Quiz 2', date: ctx.date(12) }], Ordinary: [{ title: 'Quiz 3', date: ctx.date(13) }] });
  const events = await a.events();
  assert.equal(one(events, /quiz 2/i).date, ctx.date(12), 'the post with the odd character is read');
  assert.equal(one(events, /quiz 3/i).date, ctx.date(13), 'and so is the one posted with it');
});

test('(extra) asking for a check several times at once starts one check', async () => {
  const a = await connectedState(ctx);
  const [{ n: before }] = await ctx.sql<{ n: number }[]>`SELECT count(*)::int AS n FROM sync_runs`;
  const answers = await Promise.all(Array.from({ length: 6 }, () => a.post('/api/sync')));
  assert.ok(answers.every((r) => r.status === 200 && r.body.running === true), 'each request is told a check is running');
  assert.equal((await a.waitSync()).error, null);
  await sleep(300); // long enough for a second check to have started, had one been allowed
  const [{ n: after }] = await ctx.sql<{ n: number }[]>`SELECT count(*)::int AS n FROM sync_runs`;
  assert.equal(after - before, 1, 'one check ran');
  assert.equal((await a.json('/api/sync')).running, false);
});
