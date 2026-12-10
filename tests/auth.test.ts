// Section 8.1, Authentication. Driven through the HTTP API; "browser 1/2" are two cookie jars.
// Not automatable here: TC-AUTH-01, 02 and 04 as written (real Google sign-in). The parts of
// 01 and 02 that do not depend on Google are run through the development sign-in and say so.

import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { ADMIN, BASE, BLOB_DIR, Browser, connectedState, FAKE_HOST_KEY, reset, signIn, standardState, startFakeModel, STUDENT_A, STUDENT_B, suite, TOKEN_A, TOKEN_B, userId } from './helpers.ts';

const ctx = suite();

const count = async (table: string, uid: number) => (await ctx.sql.unsafe(`SELECT count(*)::int AS n FROM ${table} WHERE user_id = $1`, [uid]))[0].n as number;
const usersWith = async (email: string) => (await ctx.sql`SELECT count(*)::int AS n FROM users WHERE email = ${email}`)[0].n as number;

test('TC-AUTH-01 [dev sign-in in place of Google] first sign-in creates one account with a calendar link (steps 3, 4)', async () => {
  await reset(ctx);
  const anon = new Browser();
  assert.equal((await anon.get('/api/me')).status, 401, 'step 1: nothing is shown before signing in');
  const a = await signIn(STUDENT_A);
  assert.equal((await a.json('/api/me')).email, STUDENT_A);
  assert.equal(await usersWith(STUDENT_A), 1);
  assert.match(await a.feedUrl(), /^http:\/\/localhost:4327\/feed\/[A-Za-z0-9_-]+\.ics$/);
});

test('TC-AUTH-02 [dev sign-in in place of Google] returning sign-in opens the same account', async () => {
  await reset(ctx);
  const first = await signIn(STUDENT_A);
  const link = await first.feedUrl();
  await first.post('/auth/logout');
  const second = await signIn(STUDENT_A);
  assert.equal((await second.json('/api/me')).email, STUDENT_A);
  assert.equal(await usersWith(STUDENT_A), 1);
  assert.equal(await second.feedUrl(), link, 'the calendar link is unchanged');
});

test('TC-AUTH-03 development sign-in', async () => {
  await reset(ctx);
  const config = await (await fetch(`${BASE}/auth/config`)).json();
  assert.equal(config.dev, true, 'step 1: development sign-in is offered');
  const b = new Browser();
  const refused = await b.post('/auth/dev', { email: 'someone@gmail.com' });
  assert.equal(refused.status, 400);
  assert.equal(refused.body.error, 'Enter a case.edu address.');
  assert.equal(b.cookie, null);
  assert.equal((await b.get('/api/me')).status, 401, 'step 2: not signed in');
  assert.equal(await usersWith('someone@gmail.com'), 0);
  const ok = await b.post('/auth/dev', { email: STUDENT_A });
  assert.equal(ok.status, 200);
  assert.equal((await b.json('/api/me')).email, STUDENT_A);
});

test('TC-AUTH-03 (extra) addresses that only look like case.edu are refused', async () => {
  await reset(ctx);
  for (const email of ['a@case.edu.evil.com', 'a@evilcase.edu', 'a@sub.case.edu', 'a@case.edu@gmail.com', '', null, { $ne: 1 }]) {
    const b = new Browser();
    const r = await b.post('/auth/dev', { email });
    assert.equal(r.status, 400, `${JSON.stringify(email)} -> ${r.status}`);
    assert.equal(b.cookie, null);
  }
  assert.equal((await ctx.sql`SELECT count(*)::int AS n FROM users`)[0].n, 0);
});

test('TC-AUTH-03 (extra) development sign-in is refused in production even when switched on', async () => {
  await reset(ctx);
  await ctx.restartServer({ NODE_ENV: 'production', EASEL_DEV_LOGIN: '1' });
  try {
    assert.equal((await (await fetch(`${BASE}/auth/config`)).json()).dev, false, 'the sign-in screen is told development sign-in is off');
    const res = await new Browser().post('/auth/dev', { email: STUDENT_A });
    assert.equal(res.status, 400);
    assert.match(res.body.error, /switched off/);
    assert.equal((await ctx.sql`SELECT 1 FROM users`).length, 0, 'no account was created');
    assert.match(ctx.serverLog(), /EASEL_DEV_LOGIN=1 is ignored/, 'the server says so when it starts');
  } finally {
    await ctx.restartServer();
  }
});

test('TC-AUTH-05 sign out of the current session', async () => {
  await reset(ctx);
  const b1 = await signIn(STUDENT_A);
  const b2 = await signIn(STUDENT_A);
  assert.equal((await b1.json('/api/me')).sessions, 2, 'step 1: signed in on 2 devices');
  const out = await b1.post('/auth/logout');
  assert.equal(out.status, 200);
  assert.equal((await b1.get('/api/me')).status, 401, 'step 3');
  const me2 = await b2.get('/api/me');
  assert.equal(me2.status, 200, 'step 4: browser 2 is still signed in');
  assert.equal(me2.body.sessions, 1);
});

test('TC-AUTH-05 (extra) the old cookie value is dead after sign-out', async () => {
  await reset(ctx);
  const b1 = await signIn(STUDENT_A);
  const old = b1.cookie;
  await b1.post('/auth/logout');
  const replay = new Browser();
  replay.cookie = old;
  assert.equal((await replay.get('/api/me')).status, 401);
});

test('TC-AUTH-06 sign out everywhere', async () => {
  await reset(ctx);
  const b1 = await signIn(STUDENT_A);
  const b2 = await signIn(STUDENT_A);
  const other = await signIn(STUDENT_B);
  assert.equal((await b1.post('/auth/logout-all')).status, 200);
  assert.equal((await b1.get('/api/me')).status, 401, 'step 1');
  assert.equal((await b2.get('/api/me')).status, 401, 'step 2');
  assert.equal(await count('sessions', await userId(ctx, STUDENT_A)), 0, 'step 3');
  assert.equal((await other.get('/api/me')).status, 200, 'another account is not signed out');
});

test('TC-AUTH-07 sessions end after 3 days without activity', async () => {
  await reset(ctx);
  const b1 = await signIn(STUDENT_A);
  const b2 = await signIn(STUDENT_A);
  const uid = await userId(ctx, STUDENT_A);
  await ctx.sql`UPDATE sessions SET last_seen_at = now() - interval '2 days 23 hours' WHERE user_id = ${uid}`;
  assert.equal((await b1.get('/api/me')).status, 200, 'step 1: still signed in just under 3 days');
  await ctx.sql`UPDATE sessions SET last_seen_at = now() - interval '3 days 1 minute' WHERE user_id = ${uid}`;
  assert.equal((await b1.get('/api/me')).status, 401, 'step 2');
  assert.equal((await b2.get('/api/me')).status, 401, 'step 3');
  assert.equal(await count('sessions', uid), 0, 'step 4');
});

test('TC-AUTH-08 [stand-in] delete the account and all its data', async () => {
  const a = await standardState(ctx);
  const uid = await userId(ctx, STUDENT_A);
  const link = await a.feedUrl();
  assert.equal((await fetch(link)).status, 200);
  const blobs = (await ctx.sql<{ sha: string }[]>`SELECT DISTINCT r.blob_sha AS sha FROM revisions r JOIN sources s ON s.id = r.source_id WHERE s.user_id = ${uid} AND r.blob_sha IS NOT NULL`).map((r) => r.sha);
  assert.equal(blobs.length, 3, 'precondition: three fixture files were downloaded');
  for (const sha of blobs) assert.ok(existsSync(join(BLOB_DIR, sha.slice(0, 2), sha)), 'precondition: the file is stored under data-test/');
  for (const t of ['courses', 'sources', 'events', 'sessions', 'sync_runs']) assert.ok((await count(t, uid)) > 0, `precondition: ${t} has rows`);

  const done = await a.post('/api/account/delete');
  assert.equal(done.status, 200);
  assert.equal((await a.get('/api/me')).status, 401, 'step 3: signed out');
  assert.equal(await usersWith(STUDENT_A), 0, 'step 4');
  for (const t of ['courses', 'sources', 'events', 'sessions', 'sync_runs']) assert.equal(await count(t, uid), 0, `step 4: ${t}`);
  assert.equal((await ctx.sql`SELECT count(*)::int AS n FROM refs WHERE user_id = ${uid}`)[0].n, 0);
  const gone = await fetch(link);
  assert.equal(gone.status, 404, 'step 5');
  assert.match(await gone.text(), /This calendar link is no longer valid/);
  for (const sha of blobs) assert.ok(!existsSync(join(BLOB_DIR, sha.slice(0, 2), sha)), `step 6: file ${sha.slice(0, 8)} is still stored`);
  assert.equal((await ctx.sql`SELECT count(*)::int AS n FROM texts`)[0].n, 0, 'converted text that only this account held is removed');
  assert.equal((await ctx.sql`SELECT count(*)::int AS n FROM extraction_cache`)[0].n, 0, 'cached answers that only this account held are removed');

  const again = await signIn(STUDENT_A);
  const me = await again.json('/api/me');
  assert.equal(me.canvas_connected, false, 'step 7: a new, empty account');
  assert.notEqual(await userId(ctx, STUDENT_A), uid);
  assert.deepEqual(await again.json('/api/courses'), []);
  assert.deepEqual(await again.events(), []);
  assert.notEqual(await again.feedUrl(), link);
});

test('TC-AUTH-08 (extra) files another account also holds are kept', async () => {
  const a = await connectedState(ctx);
  // A second account that reads the same course with the same Canvas token holds the same files.
  const other = await signIn('student.c@case.edu');
  await other.connectCanvas(TOKEN_A);
  const uid = await userId(ctx, STUDENT_A);
  const blobs = (await ctx.sql<{ sha: string }[]>`SELECT DISTINCT r.blob_sha AS sha FROM revisions r JOIN sources s ON s.id = r.source_id WHERE s.user_id = ${uid} AND r.blob_sha IS NOT NULL`).map((r) => r.sha);
  assert.equal((await a.post('/api/account/delete')).status, 200);
  for (const sha of blobs) assert.ok(existsSync(join(BLOB_DIR, sha.slice(0, 2), sha)), 'a shared file was removed');
  const file = await other.source('Project Guidelines.pdf');
  assert.equal((await other.get(`/api/blobs/${file.revisions[0].blob_sha}`)).status, 200, 'the other account can still open its copy');
});

test('TC-AUTH-09 register a Canvas access token', async () => {
  await reset(ctx);
  const a = await signIn(STUDENT_A);
  assert.equal((await a.json('/api/me')).canvas_connected, false, 'step 1');

  const short = await a.post('/api/canvas', { token: 'abc' });
  assert.equal(short.status, 400, 'step 2');
  assert.equal(short.body.error, 'Paste the whole access token from Canvas.');
  assert.equal((await a.json('/api/me')).canvas_connected, false);

  const fake = await a.post('/api/canvas', { token: 'x'.repeat(70) });
  assert.equal(fake.status, 400, 'step 3');
  assert.equal(fake.body.error, 'Canvas did not accept that token. Check you copied all of it.');
  assert.equal((await a.json('/api/me')).canvas_connected, false);
  assert.equal((await a.json('/api/sync')).running, false, 'no check starts for a refused token');

  const ok = await a.post('/api/canvas', { token: TOKEN_A });
  assert.equal(ok.status, 200, 'step 4');
  assert.equal(ok.body.canvas_connected, true);
  assert.equal(ok.body.canvas_host, 'localhost:4400');
  const status = await a.waitSync();
  assert.equal(status.error, null, 'step 5');
  assert.ok(status.last, 'a finished check is recorded');
  const courses = await a.json('/api/courses');
  assert.deepEqual(courses.map((c: any) => [c.code, c.enabled]), [['TEST 101', true]]);

  for (const path of ['/api/me', '/api/courses', '/api/sync', '/api/events', '/api/changes', `/api/courses/${courses[0].id}/sources`]) {
    assert.ok(!(await a.get(path)).text.includes(TOKEN_A), `step 6: ${path} returns the token`);
  }
  assert.ok(!ok.text.includes(TOKEN_A), 'step 6: the connect response returns the token');
});

test('TC-AUTH-09 (extra) a token for a student enrolled in nothing connects and shows no courses', async () => {
  await reset(ctx);
  const b = await signIn(STUDENT_B);
  const s = await b.connectCanvas(TOKEN_B);
  assert.equal(s.error, null);
  assert.deepEqual(await b.json('/api/courses'), []);
});

test('TC-AUTH-10 delete a stored Canvas access token', async () => {
  const a = await connectedState(ctx);
  const eventsBefore = await a.events();
  const sourcesBefore = await a.sources();
  assert.ok(eventsBefore.length > 0 && sourcesBefore.length > 0);

  const r = await a.post('/api/canvas/remove');
  assert.equal(r.status, 200);
  assert.equal(r.body.canvas_connected, false, 'step 2');
  const [row] = await ctx.sql`SELECT canvas_token_enc FROM users WHERE email = ${STUDENT_A}`;
  assert.equal(row.canvas_token_enc, null, 'step 3');

  const asked = ctx.mock.control({ op: 'requests' }).length;
  const s = await a.check();
  assert.equal(s.error, 'Connect your Canvas account first.', 'step 4');
  assert.equal(ctx.mock.control({ op: 'requests' }).length, asked, 'Canvas is not contacted after disconnecting');

  assert.deepEqual((await a.events()).map((e) => e.id), eventsBefore.map((e) => e.id), 'step 5: dates are still shown');
  assert.equal((await a.sources()).length, sourcesBefore.length, 'step 5: items are still shown');
});

test('TC-AUTH-11 steps 1-2: store a personal API key (a made-up key; no model request is made)', async () => {
  await reset(ctx);
  const a = await signIn(STUDENT_A);
  const short = await a.post('/api/llm-key', { key: 'short' });
  assert.equal(short.status, 400);
  assert.equal(short.body.error, 'Paste the whole API key.');
  assert.equal((await a.json('/api/me')).has_llm_key, false);
  const key = 'sk-ant-test-not-a-real-key-000000000000';
  const saved = await a.post('/api/llm-key', { key });
  assert.equal(saved.status, 200);
  assert.equal(saved.body.has_llm_key, true);
  assert.ok(!saved.text.includes(key) && !(await a.get('/api/me')).text.includes(key), 'the key is not displayed');
});

test('TC-AUTH-11 steps 3-5 [fake model]: documents are read with the personal key', async () => {
  // The model's address is a local fake that records the key on each request (see startFakeModel),
  // so "which key was charged" is observed directly instead of in the provider's console.
  const fake = await startFakeModel();
  await ctx.restartServer({ EASEL_AUTO_EXTRACT: '1', ANTHROPIC_BASE_URL: fake.url });
  try {
    await reset(ctx);
    const a = await signIn(STUDENT_A);
    const personal = 'sk-ant-test-personal-key-not-real-000000';
    assert.equal((await a.post('/api/llm-key', { key: personal })).status, 200);
    const s = await a.connectCanvas(TOKEN_A);
    assert.equal(s.error, null);
    assert.equal(s.unread, 0, 'step 3: the documents were read during the check');
    assert.ok(fake.keys.length >= 3, `step 3: the model was asked (${fake.keys.length} requests)`);
    assert.deepEqual([...new Set(fake.keys)], [personal], 'step 4: every request carried the personal key, none the host key');
    const paidBy = await ctx.sql`SELECT DISTINCT own_key FROM extraction_cache WHERE user_id = ${await userId(ctx, STUDENT_A)}`;
    assert.deepEqual(paidBy.map((r) => r.own_key), [true], 'step 5: the usage is recorded against the personal key');
    const overview = await (await signIn(ADMIN)).json('/api/admin');
    assert.equal(overview.host_input_tokens, 0, 'step 5: nothing charged to the host key');
    assert.equal(overview.host_output_tokens, 0);
  } finally {
    await ctx.restartServer();
    await fake.close();
  }
});

test('TC-AUTH-12 steps 1-2: remove the personal API key', async () => {
  await reset(ctx);
  const a = await signIn(STUDENT_A);
  await a.post('/api/llm-key', { key: 'sk-ant-test-not-a-real-key-000000000000' });
  const removed = await a.post('/api/llm-key/remove');
  assert.equal(removed.status, 200);
  assert.equal(removed.body.has_llm_key, false);
  const [row] = await ctx.sql`SELECT llm_key_enc FROM users WHERE email = ${STUDENT_A}`;
  assert.equal(row.llm_key_enc, null);
});

test('TC-AUTH-12 steps 3-4 [fake model]: documents are read with the host key again', async () => {
  const fake = await startFakeModel();
  await ctx.restartServer({ EASEL_AUTO_EXTRACT: '1', ANTHROPIC_BASE_URL: fake.url });
  try {
    await reset(ctx);
    const a = await signIn(STUDENT_A);
    await a.post('/api/llm-key', { key: 'sk-ant-test-personal-key-not-real-000000' });
    assert.equal((await a.post('/api/llm-key/remove')).body.has_llm_key, false);
    const s = await a.connectCanvas(TOKEN_A);
    assert.equal(s.error, null);
    assert.equal(s.unread, 0, 'step 3: the documents were read during the check');
    assert.ok(fake.keys.length >= 3);
    assert.deepEqual([...new Set(fake.keys)], [FAKE_HOST_KEY], 'step 3: every request carried the host key');
    const overview = await (await signIn(ADMIN)).json('/api/admin');
    assert.ok(overview.host_input_tokens > 0 && overview.host_output_tokens > 0, 'step 4: the usage is charged to the host key');
  } finally {
    await ctx.restartServer();
    await fake.close();
  }
});

test('TC-AUTH-13 [stand-in] administrator overview (steps 1-4)', async () => {
  const a = await standardState(ctx);
  const admin = await signIn(ADMIN);
  assert.equal((await admin.json('/api/me')).is_admin, true, 'step 1');
  const res = await admin.get('/api/admin');
  assert.equal(res.status, 200);
  const row = res.body.users.find((u: any) => u.email === STUDENT_A);
  assert.ok(row, 'Student A is listed');
  assert.ok(res.body.users.some((u: any) => u.email === ADMIN), 'every account is listed');
  for (const col of ['canvas_connected', 'sources', 'events', 'last_sync', 'extraction_failures', 'input_tokens', 'output_tokens', 'own_llm_key']) assert.ok(col in row, `step 1: column ${col}`);
  assert.equal(row.canvas_connected, true, 'step 2');
  assert.ok(row.sources > 0 && row.events > 0);
  assert.equal(row.own_llm_key, false);
  for (const leak of ['TEST 101', 'Easel Test Course', 'Homework', 'Midterm', 'Quiz 1', 'Project Guidelines', ctx.date(7), ctx.date(14)]) {
    assert.ok(!res.text.includes(leak), `step 2: the overview shows course content (${leak})`);
  }
  assert.equal(res.body.users.length, 2, 'step 3: number of accounts');
  for (const f of ['model_calls', 'host_input_tokens', 'host_output_tokens']) assert.equal(typeof res.body[f], 'number', `step 3: ${f}`);

  assert.equal((await a.json('/api/me')).is_admin, false, 'step 4');
  const refused = await a.get('/api/admin');
  assert.equal(refused.status, 403);
  assert.equal(refused.body.error, 'Administrators only');
});

test('TC-AUTH-13 step 5: controls for the host key and for limiting a student (not built)', { todo: 'not built: no such API route exists in src/server.ts' }, () => {
  assert.fail('no route to set the host-owned API key or to limit a student\'s usage');
});
