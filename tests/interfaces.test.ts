// Section 8.8, Interfaces and security: the parts a request can check.
// TC-INT-05 to 08 are about the browser screen (navigation, keyboard, widths, accessibility);
// TC-INT-04, 09 and 10 are not built or need a hosted deployment. None of those is here.

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { test } from 'node:test';
import { BASE, Browser, connectedState, DB_NAME, EV, one, parseFeed, ROOT, signIn, STUDENT_A, STUDENT_B, suite, TOKEN_A, TOKEN_B } from './helpers.ts';

const ctx = suite();

test('TC-INT-01 nothing is available without signing in', async () => {
  const a = await connectedState(ctx);
  const pdf = await a.source('Project Guidelines.pdf', 'file');
  const someSource = pdf.id;
  const someEvent = one(await a.events(), EV.hw1).id;
  const blob = `/api/blobs/${pdf.revisions[0].blob_sha}`;
  assert.equal((await a.get(blob)).status, 200, 'precondition: the address works when signed in');
  const canvasRequests = () => ctx.mock.control({ op: 'requests' }).length as number;
  const asked = canvasRequests();
  const runs = async () => (await ctx.sql`SELECT count(*)::int AS n FROM sync_runs`)[0].n;
  const runsBefore = await runs();

  const anon = new Browser();
  for (const path of ['/api/me', '/api/courses', '/api/events', '/api/changes', '/api/feed', '/api/sync', '/api/admin', `/api/sources/${someSource}`, `/api/events/${someEvent}`, '/api/sources/1', '/api/events/1', blob, `/api/courses/${(await a.course()).id}/sources`]) {
    const r = await anon.get(path);
    assert.equal(r.status, 401, `step 1: GET ${path}`);
    assert.deepEqual(r.body, { error: 'Sign in to continue' }, `step 1: GET ${path} returns only the message`);
  }
  for (const [path, body] of [
    ['/api/sync', {}], ['/api/canvas', { token: TOKEN_A }], [`/api/events/${someEvent}`, { status: 'rejected' }], ['/api/events/1', { status: 'rejected' }],
    ['/api/canvas/remove', {}], ['/api/llm-key', { key: 'k'.repeat(40) }], ['/api/feed/rotate', {}], ['/api/account/delete', {}], ['/auth/logout-all', {}],
  ] as const) {
    const r = await anon.post(path, body);
    assert.equal(r.status, 401, `step 2: POST ${path}`);
  }
  assert.equal(canvasRequests(), asked, 'step 2: no check of Canvas started');
  assert.equal(await runs(), runsBefore, 'step 2: no check of Canvas started');
  assert.equal(one(await a.events(), EV.hw1).user_status, null, 'step 2: nothing was changed');
  assert.equal((await a.json('/api/me')).canvas_connected, true);

  const feed = await anon.get('/feed/notarealtoken.ics');
  assert.equal(feed.status, 404, 'step 3');

  const cross = await a.post('/api/sync', {}, { Origin: 'http://evil.example' });
  assert.equal(cross.status, 403, 'step 4');
  assert.equal(cross.body.error, 'Cross-site request refused');
  assert.equal(await runs(), runsBefore, 'step 4: the refused request started nothing');
});

test('TC-INT-01 (extra) a made-up or tampered cookie is not a session', async () => {
  const a = await connectedState(ctx);
  for (const value of ['x', a.cookie!.slice(0, -1) + (a.cookie!.endsWith('A') ? 'B' : 'A'), `${a.cookie}x`, "' OR 1=1 --"]) {
    const b = new Browser();
    b.cookie = value;
    assert.equal((await b.get('/api/me')).status, 401, JSON.stringify(value));
  }
});

test('TC-INT-01 (extra) cross-site requests a browser labels are refused, same-site ones are not', async () => {
  const a = await connectedState(ctx);
  assert.equal((await a.post('/api/feed/rotate', {}, { 'Sec-Fetch-Site': 'cross-site' })).status, 403);
  assert.equal((await a.post('/api/feed/rotate', {}, { 'Sec-Fetch-Site': 'same-site' })).status, 403, 'another subdomain is not this site');
  assert.equal((await a.post('/api/feed/rotate', {}, { 'Sec-Fetch-Site': 'same-origin', Origin: BASE })).status, 200);
  assert.equal((await a.post('/api/feed/rotate', {}, { Origin: BASE })).status, 200);
  const anon = new Browser();
  assert.equal((await anon.post('/auth/dev', { email: STUDENT_A }, { Origin: 'http://evil.example' })).status, 403, 'sign-in cannot be forged from another site either');
});

test('TC-INT-02 one student cannot reach another\'s data', async () => {
  const a = await connectedState(ctx);
  const course = await a.course();
  const pdf = await a.source('Project Guidelines.pdf', 'file');
  const hw1 = one(await a.events(), EV.hw1);
  const blob = `/api/blobs/${pdf.revisions[0].blob_sha}`;

  const b = await signIn(STUDENT_B);
  assert.equal((await b.json('/api/me')).canvas_connected, false, 'step 1');
  assert.deepEqual(await b.json('/api/courses'), [], 'step 1: no courses');
  assert.deepEqual(await b.json('/api/events'), [], 'step 1: no dates');
  assert.deepEqual(await b.json('/api/changes'), [], 'step 1: no changes');

  assert.equal((await b.get(`/api/sources/${pdf.id}`)).status, 404, 'step 2');
  assert.equal((await b.get(`/api/events/${hw1.id}`)).status, 404, 'step 2');
  const list = await b.get(`/api/courses/${course.id}/sources`);
  assert.equal(list.status, 200, 'step 3');
  assert.deepEqual(list.body, [], 'step 3: an empty list');
  const file = await b.get(blob);
  assert.equal(file.status, 404, 'step 4');
  assert.equal(file.body.error, 'File not stored');

  assert.equal((await b.post(`/api/events/${hw1.id}`, { status: 'rejected' })).status, 404, 'step 5');
  assert.equal((await b.post(`/api/events/${hw1.id}`, { viewed: true })).status, 404, 'step 5');
  assert.equal((await b.post(`/api/courses/${course.id}`, { enabled: false })).status, 404, 'step 5');

  const after = one(await a.events(), EV.hw1);
  assert.deepEqual([after.user_status, after.viewed_at, after.date], [null, hw1.viewed_at, hw1.date], 'step 6: the dated item is unchanged');
  assert.equal((await a.course()).enabled, true, 'step 6: the course is unchanged');

  const res = await fetch(await b.feedUrl());
  assert.equal(res.status, 200, 'step 7');
  const feed = parseFeed(await res.text());
  assert.equal(feed.lines[0], 'BEGIN:VCALENDAR');
  assert.equal(feed.lines.at(-1), 'END:VCALENDAR');
  assert.equal(feed.events.length, 0, 'step 7: a valid, empty calendar');
  assert.notEqual(await b.feedUrl(), await a.feedUrl());
});

test('TC-INT-02 (extra) two students with Canvas connected each see only their own', async () => {
  const a = await connectedState(ctx);
  const b = await signIn(STUDENT_B);
  await b.connectCanvas(TOKEN_B); // enrolled in nothing
  assert.deepEqual(await b.json('/api/courses'), []);
  assert.deepEqual(await b.json('/api/events'), []);
  // A third account that reads the same course: same content, separate rows.
  const c = await signIn('student.c@case.edu');
  await c.connectCanvas(TOKEN_A);
  const aHw1 = one(await a.events(), EV.hw1);
  const cHw1 = one(await c.events(), EV.hw1);
  assert.notEqual(aHw1.id, cHw1.id);
  assert.equal((await c.post(`/api/events/${cHw1.id}`, { status: 'rejected' })).status, 200);
  assert.equal(one(await a.events(), EV.hw1).user_status, null, "one student's decision does not touch another's item");
  assert.equal((await c.get(`/api/events/${aHw1.id}`)).status, 404);
  assert.equal((await a.feed()).events.length, 4);
  assert.equal((await c.feed()).events.length, 3);
});

test('TC-INT-03 stored secrets are encrypted (steps 1-4)', async () => {
  const a = await connectedState(ctx);
  const apiKey = 'sk-ant-test-not-a-real-key-0123456789abcdef';
  assert.equal((await a.post('/api/llm-key', { key: apiKey })).status, 200);
  const linkToken = /\/feed\/(.+)\.ics$/.exec(await a.feedUrl())![1];
  const cookie = a.cookie!;
  await a.check();
  const secrets = { 'Canvas token': TOKEN_A, 'API key': apiKey, 'calendar link token': linkToken, 'session cookie': cookie };

  const [row] = await ctx.sql`SELECT canvas_token_enc, llm_key_enc, feed_token_enc, feed_token_hash FROM users WHERE email = ${STUDENT_A}`;
  for (const col of ['canvas_token_enc', 'llm_key_enc', 'feed_token_enc', 'feed_token_hash']) {
    assert.ok(row[col], `${col} is stored`);
    for (const [name, plain] of Object.entries(secrets)) assert.ok(!String(row[col]).includes(plain), `step 1: ${col} contains the ${name}`);
  }
  // Encrypted, not merely encoded: storing the same value twice gives different text.
  await a.post('/api/llm-key', { key: apiKey });
  const [again] = await ctx.sql`SELECT llm_key_enc FROM users WHERE email = ${STUDENT_A}`;
  assert.notEqual(again.llm_key_enc, row.llm_key_enc);
  assert.ok(!Buffer.from(String(row.canvas_token_enc).split('.').at(-1)!, 'base64url').toString('latin1').includes(TOKEN_A), 'step 1: the stored token is only encoded');

  const hashes = await ctx.sql<{ token_hash: string }[]>`SELECT token_hash FROM sessions`;
  assert.ok(hashes.length > 0 && hashes.every((h) => h.token_hash !== cookie), 'step 2');

  const dump = execFileSync('docker', ['compose', 'exec', '-T', 'db', 'pg_dump', '-U', 'easel', DB_NAME], { cwd: ROOT, maxBuffer: 256 * 1024 * 1024 }).toString('utf8');
  assert.match(dump, /student\.a@case\.edu/, 'the dump is of the test database and has the account in it');
  for (const [name, plain] of Object.entries(secrets)) assert.ok(!dump.includes(plain), `step 3: the database dump contains the ${name}`);

  const log = ctx.serverLog();
  for (const [name, plain] of Object.entries(secrets)) assert.ok(!log.includes(plain), `step 4: the server log contains the ${name}`);
});

test('TC-INT-03 (extra) the server refuses to start without a usable EASEL_SECRET', async () => {
  try {
    await assert.rejects(ctx.restartServer({ EASEL_SECRET: 'too-short' }), /Easel server exited \(1\)[\s\S]*Easel cannot start: EASEL_SECRET must be set to at least 32 characters/);
  } finally {
    await ctx.restartServer();
  }
  assert.equal((await fetch(`${BASE}/auth/config`)).status, 200, 'and starts again with the real one');
});

test('TC-INT-04 (part of step 4, local) the session cookie is HttpOnly, and Secure when Easel is served over https', async () => {
  const r = await new Browser().post('/auth/dev', { email: STUDENT_A });
  const cookie = r.headers.getSetCookie().find((c) => c.startsWith('easel_session='))!;
  assert.match(cookie, /; HttpOnly/);
  assert.match(cookie, /; SameSite=Lax/);
  await ctx.restartServer({ EASEL_URL: 'https://easel.example' });
  try {
    const s = await new Browser().post('/auth/dev', { email: STUDENT_A });
    assert.match(s.headers.getSetCookie().find((c) => c.startsWith('easel_session='))!, /; Secure/);
  } finally {
    await ctx.restartServer();
  }
});
