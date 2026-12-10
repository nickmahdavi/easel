// Shared plumbing for the functional tests (docs/FUNCTIONAL_TESTS.md).
//
// Each test file calls `suite()` once. That takes a cross-process lock (so the
// files run one at a time even though `node --test` starts them in parallel),
// starts the Canvas mock on 4400 and an Easel server on 4327 against the
// `easel_test` database, and tears both down afterwards.
//
// Safety rules these helpers enforce:
//   - the database is always `easel_test`, never `easel`
//   - stored files go to data-test/, never data/
//   - the server never gets an Anthropic key and never has EASEL_AUTO_EXTRACT,
//     unless EASEL_TEST_PAID=1 (which this suite's author never set)
//   - Canvas is always the mock on localhost:4400
//
// MODEL OUTPUT STAND-IN. With no model, documents are never read. For the cases
// about what Easel does *with* extracted dates (review, reconciliation, feed),
// `standIn()` writes the answer the model would have given into the test
// database's `extraction_cache` table, keyed by the app's own prompt hash; the
// next check of Canvas then applies it through the app's normal cached-answer
// path (src/extract.ts extractAll, cachedOnly) into `extractions`, and
// reconciles. Tests that rely on this say "[stand-in]" in their name.

import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { after, before } from 'node:test';
import postgres from 'postgres';
import { EXTRACTOR_VERSION, pendingJobs, promptHash } from '../src/extract.ts';
import { startMockCanvas, TOKEN_A, TOKEN_B } from './mock-canvas.ts';

export { TOKEN_A, TOKEN_B };

export const ROOT = resolve(import.meta.dirname, '..');
export const PORT = 4327;
export const BASE = `http://localhost:${PORT}`;
export const MOCK_PORT = 4400;
export const DB_NAME = 'easel_test';
export const DB_URL = `postgres://easel:easel@localhost:5433/${DB_NAME}`;
const ADMIN_DB_URL = 'postgres://easel:easel@localhost:5433/postgres';
export const DATA_DIR = resolve(ROOT, 'data-test');
export const BLOB_DIR = resolve(DATA_DIR, 'blobs');

/** Only when the owner explicitly allows spending: the real model reads the documents. */
export const PAID = process.env.EASEL_TEST_PAID === '1';
/** The host's key in tests that use the fake model. Not a real key. */
export const FAKE_HOST_KEY = 'sk-ant-test-host-key-not-real-0000000000';
/** Skip option for cases that need the real model. */
export const paidOnly = PAID ? {} : { skip: 'needs the language model: set EASEL_TEST_PAID=1 (spends API credits)' };

export const STUDENT_A = 'student.a@case.edu';
export const STUDENT_B = 'student.b@case.edu';
export const ADMIN = 'admin@case.edu';

export type Mock = Awaited<ReturnType<typeof startMockCanvas>>;
type Sql = postgres.Sql<{}>;

// ---- HTTP client with a cookie jar (one "browser")

export type Res = { status: number; body: any; text: string; headers: Headers };

export class Browser {
  cookie: string | null = null;

  async request(method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<Res> {
    const res = await fetch(path.startsWith('http') ? path : BASE + path, {
      method,
      redirect: 'manual',
      headers: {
        ...(this.cookie ? { cookie: `easel_session=${this.cookie}` } : {}),
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
        ...headers,
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    for (const c of res.headers.getSetCookie()) {
      const m = /^easel_session=([^;]*)/.exec(c);
      if (m) this.cookie = m[1] ? decodeURIComponent(m[1]) : null;
    }
    const text = await res.text();
    let parsed: any = null;
    try {
      parsed = JSON.parse(text);
    } catch {}
    return { status: res.status, body: parsed, text, headers: res.headers };
  }
  get(path: string, headers?: Record<string, string>) {
    return this.request('GET', path, undefined, headers);
  }
  post(path: string, body: unknown = {}, headers?: Record<string, string>) {
    return this.request('POST', path, body, headers);
  }

  /** GET that must succeed; returns the JSON. */
  async json(path: string): Promise<any> {
    const r = await this.get(path);
    assert.equal(r.status, 200, `GET ${path} -> ${r.status} ${r.text.slice(0, 200)}`);
    return r.body;
  }

  /** Wait for the running check of Canvas to finish; returns the final status. */
  async waitSync(timeoutMs = 60_000): Promise<any> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const s = await this.json('/api/sync');
      if (!s.running) return s;
      if (Date.now() > deadline) throw new Error('check of Canvas did not finish in time');
      await sleep(50);
    }
  }
  /** "Check Canvas now", and wait. */
  async check(): Promise<any> {
    const r = await this.post('/api/sync');
    assert.equal(r.status, 200, `POST /api/sync -> ${r.status} ${r.text}`);
    return this.waitSync();
  }
  async connectCanvas(token = TOKEN_A): Promise<any> {
    const r = await this.post('/api/canvas', { token });
    assert.equal(r.status, 200, `POST /api/canvas -> ${r.status} ${r.text}`);
    return this.waitSync();
  }
  async feedUrl(): Promise<string> {
    return (await this.json('/api/feed')).url;
  }
  async feed(): Promise<Feed> {
    const res = await fetch(await this.feedUrl());
    assert.equal(res.status, 200);
    return parseFeed(await res.text());
  }
  events(): Promise<any[]> {
    return this.json('/api/events');
  }
  /** The fixture course as this user sees it. */
  async course(): Promise<any> {
    const c = (await this.json('/api/courses')).find((x: any) => x.code === 'TEST 101');
    assert.ok(c, 'TEST 101 is not in /api/courses');
    return c;
  }
  async sources(): Promise<any[]> {
    return this.json(`/api/courses/${(await this.course()).id}/sources`);
  }
  /** One item of the course by title (and optionally kind), in full. */
  async source(title: string | RegExp, kind?: string): Promise<any> {
    const all = await this.sources();
    const hit = all.filter((s) => (typeof title === 'string' ? s.title === title : title.test(s.title)) && (!kind || s.kind === kind));
    assert.equal(hit.length, 1, `expected one item titled ${title}${kind ? ` (${kind})` : ''}, found ${hit.length}: ${all.map((s) => `${s.kind}:${s.title}`).join(', ')}`);
    return this.json(`/api/sources/${hit[0].id}`);
  }
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function signIn(email: string): Promise<Browser> {
  const b = new Browser();
  const r = await b.post('/auth/dev', { email });
  assert.equal(r.status, 200, `dev sign-in as ${email} -> ${r.status} ${r.text}`);
  assert.ok(b.cookie, 'no easel_session cookie was set');
  return b;
}

// ---- iCalendar

export type VEvent = { uid: string; summary: string; dtstart: string; dtend: string; description: string; url: string; props: Record<string, string> };
export type Feed = { raw: string; lines: string[]; events: VEvent[] };

const unescape = (s: string) => s.replace(/\\n/gi, '\n').replace(/\\([;,\\])/g, '$1');

export function parseFeed(raw: string): Feed {
  const lines = raw.replace(/\r\n[ \t]/g, '').split('\r\n').filter(Boolean); // unfolded
  const events: VEvent[] = [];
  let cur: Record<string, string> | null = null;
  for (const line of lines) {
    if (line === 'BEGIN:VEVENT') cur = {};
    else if (line === 'END:VEVENT' && cur) {
      events.push({ uid: cur.UID, summary: unescape(cur.SUMMARY ?? ''), dtstart: cur.DTSTART ?? cur['DTSTART;VALUE=DATE'], dtend: cur.DTEND ?? cur['DTEND;VALUE=DATE'], description: unescape(cur.DESCRIPTION ?? ''), url: cur.URL, props: cur });
      cur = null;
    } else if (cur) {
      const i = line.indexOf(':');
      cur[line.slice(0, i)] = line.slice(i + 1);
    }
  }
  return { raw, lines, events };
}

/** The UTC stamp (YYYYMMDDTHHMMSSZ) of a wall-clock time in America/New_York, computed independently of src/time.ts. */
export function easternToUtcStamp(date: string, time: string): string {
  const [y, m, d] = date.split('-').map(Number);
  const [h, min] = time.split(':').map(Number);
  // Try both possible offsets and keep the one that round-trips.
  for (const offset of [5, 4]) {
    const t = new Date(Date.UTC(y, m - 1, d, h + offset, min));
    const back = new Intl.DateTimeFormat('sv-SE', { timeZone: 'America/New_York', dateStyle: 'short', timeStyle: 'short' }).format(t);
    if (back === `${date} ${time}`) return t.toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
  }
  throw new Error(`no Eastern offset fits ${date} ${time}`);
}
export const compact = (date: string) => date.replaceAll('-', '');

// ---- The suite: lock, mock, server, database

export type Ctx = {
  mock: Mock;
  sql: Sql;
  /** Everything the server has printed (stdout and stderr). */
  serverLog: () => string;
  /** Stop the server and start it again with extra environment. */
  restartServer: (env?: Record<string, string | undefined>) => Promise<void>;
  /** D+n as YYYY-MM-DD. */
  date: (n: number) => string;
  /** "December 21, 2026", the way the fixture writes dates. */
  plain: (n: number) => string;
  /** "Monday, December 21, 2026" */
  long: (n: number) => string;
  /** UTC ISO instant of a wall-clock time on D+n in America/New_York, for Canvas due_at. */
  at: (n: number, time: string) => string;
};

function serverEnv(extra: Record<string, string | undefined>): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    DATABASE_URL: DB_URL,
    PORT: String(PORT),
    HOST: '127.0.0.1',
    EASEL_URL: BASE,
    EASEL_DEV_LOGIN: '1',
    EASEL_SYNC_MINUTES: '0',
    EASEL_ADMIN_EMAILS: ADMIN,
    CANVAS_BASE_URL: `http://localhost:${MOCK_PORT}`,
    EASEL_DATA_DIR: DATA_DIR,
    ...extra,
  };
  // A model address on this machine is the dead address of TC-EXT-15 or the fake model below. Nothing sent
  // there costs anything, so reading during a check may be switched on; the real key is never sent there.
  const localModel = /^http:\/\/127\.0\.0\.1:\d+$/.test(extra.ANTHROPIC_BASE_URL ?? '');
  if (localModel) {
    env.ANTHROPIC_API_KEY = extra.ANTHROPIC_API_KEY || FAKE_HOST_KEY;
    if (extra.EASEL_AUTO_EXTRACT !== '1') delete env.EASEL_AUTO_EXTRACT;
  } else if (PAID) {
    env.EASEL_AUTO_EXTRACT = '1';
  } else {
    env.ANTHROPIC_API_KEY = '';
    delete env.EASEL_AUTO_EXTRACT;
    delete env.ANTHROPIC_BASE_URL;
  }
  // Belt and braces: these must never be anything else.
  assert.ok(env.DATABASE_URL!.endsWith('/easel_test'));
  assert.equal(env.CANVAS_BASE_URL, `http://localhost:${MOCK_PORT}`);
  assert.equal(env.EASEL_DATA_DIR, DATA_DIR);
  return env;
}

export function suite(opts: { today?: string } = {}): Ctx {
  let child: ChildProcess | null = null;
  let log = '';
  let lockSql: Sql | null = null;
  let lock: postgres.ReservedSql | null = null;
  const ctx = {} as Ctx;

  async function start(extra: Record<string, string | undefined> = {}) {
    assert.match(readFileSync(resolve(ROOT, 'src/files.ts'), 'utf8'), /EASEL_DATA_DIR/, 'src/files.ts does not honour EASEL_DATA_DIR; refusing to start a server that would write to data/');
    child = spawn(process.execPath, ['--env-file=.env', '--disable-warning=ExperimentalWarning', 'src/server.ts'], { cwd: ROOT, env: serverEnv(extra), stdio: ['ignore', 'pipe', 'pipe'] });
    child.stdout!.on('data', (d) => (log += d));
    child.stderr!.on('data', (d) => (log += d));
    const deadline = Date.now() + 20_000;
    for (;;) {
      if (child.exitCode !== null) throw new Error(`Easel server exited (${child.exitCode}):\n${log}`);
      try {
        if ((await fetch(`${BASE}/auth/config`)).ok) return;
      } catch {}
      if (Date.now() > deadline) throw new Error(`Easel server did not start:\n${log}`);
      await sleep(100);
    }
  }
  async function stop() {
    if (!child) return;
    const c = child;
    child = null;
    if (c.exitCode === null) {
      const exited = new Promise((r) => c.once('exit', r));
      c.kill('SIGTERM');
      await exited;
    }
  }

  before(async () => {
    // One test file at a time: they share the ports and the database.
    lockSql = postgres(ADMIN_DB_URL, { max: 2, onnotice: () => {} }) as unknown as Sql;
    lock = await lockSql.reserve();
    await lock`SELECT pg_advisory_lock(43274400)`;
    if (!(await lockSql`SELECT 1 FROM pg_database WHERE datname = ${DB_NAME}`).length) await lockSql.unsafe(`CREATE DATABASE ${DB_NAME}`);

    ctx.mock = await startMockCanvas({ port: MOCK_PORT, today: opts.today });
    await start();
    // Same value parsing as the app's own connection (src/db.ts), so app code imported here sees what it expects.
    ctx.sql = postgres(DB_URL, {
      onnotice: () => {},
      types: {
        timestamptz: { to: 1184, from: [1184, 1114], serialize: (v: string | Date) => (v instanceof Date ? v.toISOString() : v), parse: (v: string) => new Date(v).toISOString() },
        date: { to: 1082, from: [1082], serialize: (v: string) => v, parse: (v: string) => v },
      },
    }) as unknown as Sql;
    const [{ db }] = await ctx.sql<{ db: string }[]>`SELECT current_database() AS db`;
    assert.equal(db, DB_NAME);
  });

  after(async () => {
    await stop();
    await ctx.mock?.close();
    await ctx.sql?.end();
    lock?.release();
    await lockSql?.end();
  });

  ctx.serverLog = () => log;
  ctx.restartServer = async (env = {}) => {
    await stop();
    await start(env);
  };
  ctx.date = (n) => ctx.mock.date(n);
  const fmt = (n: number, weekday: boolean) =>
    new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', ...(weekday ? { weekday: 'long' as const } : {}), month: 'long', day: 'numeric', year: 'numeric' }).format(new Date(`${ctx.mock.date(n)}T12:00:00Z`));
  ctx.plain = (n) => fmt(n, false);
  ctx.long = (n) => fmt(n, true);
  ctx.at = (n, time) => {
    const s = easternToUtcStamp(ctx.mock.date(n), time);
    return `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}T${s.slice(9, 11)}:${s.slice(11, 13)}:00Z`;
  };
  return ctx;
}

/** Empty database (all accounts and the shared caches) and the fixture course back to section 5. */
export async function reset(ctx: Ctx, opts: { keepCache?: boolean } = {}) {
  await ctx.sql`DELETE FROM users`;
  if (!opts.keepCache) await ctx.sql`TRUNCATE texts, extraction_cache`;
  ctx.mock.control({ op: 'reset' });
}

// ---- Stand-in for the model

export type StandInItem = {
  title: string;
  type?: string;
  date: string;
  time?: string | null;
  end_time?: string | null;
  /** A word or phrase; the quote becomes the sentence of the source that contains it. */
  quoteHas?: string;
  quote?: string;
  confidence?: 'high' | 'medium' | 'low';
  priority?: 'high' | 'medium' | 'low';
  changes_earlier_date?: boolean;
  note?: string | null;
};

export async function userId(ctx: Ctx, email: string): Promise<number> {
  const [u] = await ctx.sql<{ id: number }[]>`SELECT id FROM users WHERE email = ${email}`;
  assert.ok(u, `no user ${email}`);
  return u.id;
}

/**
 * Plays the model for every document of `email` that is waiting to be read:
 * `answers[title]` is what the model "returns" for the item with that title
 * (nothing, for titles not listed). Written to extraction_cache in the test
 * database only; the caller then runs a check of Canvas to have Easel apply it.
 * Does nothing when the real model is in use (EASEL_TEST_PAID=1).
 */
export async function standIn(ctx: Ctx, email: string, answers: Record<string, StandInItem[]>): Promise<string[]> {
  if (PAID) return [];
  const { jobs } = await pendingJobs(ctx.sql as any, await userId(ctx, email));
  const used = new Set<string>();
  for (const job of jobs) {
    const given = answers[job.title] ?? [];
    if (answers[job.title]) used.add(job.title);
    const text = job.chunks.join('\n');
    const items = given.map((g) => ({
      title: g.title,
      type: g.type ?? 'assignment',
      date: g.date,
      time: g.time ?? null,
      end_time: g.end_time ?? null,
      quote: g.quote ?? text.split(/\n|(?<=\.)\s+/).find((s) => s.includes(g.quoteHas ?? g.title)) ?? g.title,
      confidence: g.confidence ?? 'high',
      priority: g.priority ?? 'medium',
      changes_earlier_date: g.changes_earlier_date ?? false,
      note: g.note ?? null,
    }));
    for (let part = 0; part < job.chunks.length; part++) {
      await ctx.sql`
        INSERT INTO extraction_cache (prompt_hash, version, model, items)
        VALUES (${promptHash(job, part)}, ${EXTRACTOR_VERSION}, 'test-stand-in', ${ctx.sql.json((part === 0 ? items : []) as any)})
        ON CONFLICT (prompt_hash, version) DO UPDATE SET items = excluded.items`;
    }
  }
  const missing = Object.keys(answers).filter((t) => !used.has(t));
  assert.deepEqual(missing, [], `stand-in answers were given for items Easel is not waiting to read: ${missing.join(', ')} (waiting: ${jobs.map((j) => j.title).join(', ')})`);
  return jobs.map((j) => j.title);
}

/** What the model is expected to find in the untouched fixture: EV-5 to EV-10. */
export function fixtureAnswers(ctx: Ctx): Record<string, StandInItem[]> {
  return {
    'TEST 101 syllabus': [
      { title: 'Midterm Exam', type: 'exam', date: ctx.date(14), time: '10:00', end_time: '11:15', priority: 'high' },
      { title: 'Homework 5', type: 'assignment', date: ctx.date(10) },
      { title: 'Final project presentations', type: 'presentation', date: ctx.date(30), confidence: 'low', priority: 'high', note: 'The date is tentative and subject to change.' },
      { title: 'Diagnostic exam', type: 'exam', date: ctx.date(-4), priority: 'high' },
    ],
    'Quiz 1': [{ title: 'Quiz 1', type: 'quiz', date: ctx.date(9) }],
    'Project Guidelines.pdf': [{ title: 'Project proposal', type: 'project', date: ctx.date(21), time: '17:00', priority: 'high', quoteHas: 'project proposal' }],
  };
}

/**
 * The standard state of section 6.1: a fresh Student A, Canvas connected, the
 * fixture course read, and EV-1 to EV-10 present (EV-5 to EV-10 from the
 * stand-in unless PAID).
 */
export async function standardState(ctx: Ctx): Promise<Browser> {
  await reset(ctx);
  const a = await signIn(STUDENT_A);
  const s = await a.connectCanvas(TOKEN_A);
  assert.equal(s.error, null, `first check failed: ${s.error}`);
  if (!PAID) {
    await standIn(ctx, STUDENT_A, fixtureAnswers(ctx));
    const again = await a.check();
    assert.equal(again.error, null);
  }
  return a;
}

/**
 * A scenario in which Easel reads the changed documents in the SAME check that finds the change,
 * as it does with EASEL_AUTO_EXTRACT=1. Without the model this takes a rehearsal: the scenario is
 * run once with the stand-in to fill extraction_cache, the accounts are emptied (cache kept), and
 * it is run again; the second time every answer is already cached, so one check does everything.
 * `prepare` runs in the standard state before the teacher acts (to note a UID, confirm an item).
 */
export async function inOnePass(ctx: Ctx, scenario: { prepare?: (a: Browser) => Promise<void>; teacher: () => void; answers: Record<string, StandInItem[]> }): Promise<Browser> {
  if (PAID) {
    const a = await standardState(ctx);
    await scenario.prepare?.(a);
    scenario.teacher();
    assert.equal((await a.check()).error, null);
    return a;
  }
  const rehearsal = await standardState(ctx);
  scenario.teacher();
  await checkWithStandIn(ctx, rehearsal, scenario.answers);

  await reset(ctx, { keepCache: true });
  const a = await signIn(STUDENT_A);
  const first = await a.connectCanvas(TOKEN_A);
  assert.equal(first.error, null);
  assert.equal(first.unread, 0, 'rehearsal: the fixture should have been answered from the cache in the first check');
  assert.equal((await a.events()).length, 10, 'rehearsal: EV-1 to EV-10 after one check');
  await scenario.prepare?.(a);
  scenario.teacher();
  const s = await a.check();
  assert.equal(s.error, null);
  assert.equal(s.unread, 0, 'the changed documents were read in the same check');
  return a;
}

/** Canvas connected and the course read, with no document read for dates (EV-1 to EV-4 only). No model needed. */
export async function connectedState(ctx: Ctx): Promise<Browser> {
  await reset(ctx);
  const a = await signIn(STUDENT_A);
  const s = await a.connectCanvas(TOKEN_A);
  assert.equal(s.error, null, `first check failed: ${s.error}`);
  return a;
}

/** "As Teacher, post an announcement"; then check Canvas, play the model for it, and check again. */
export async function postAnnouncement(ctx: Ctx, a: Browser, title: string, sentence: string, items: StandInItem[], postedAt?: string): Promise<number> {
  const { id } = ctx.mock.control({ op: 'add', kind: 'announcement', fields: { title, message: `<p>${sentence}</p>`, ...(postedAt ? { posted_at: postedAt } : {}) } });
  await checkWithStandIn(ctx, a, { [title]: items });
  return id;
}

/** Check Canvas; if anything is then waiting to be read, play the model and check again. */
export async function checkWithStandIn(ctx: Ctx, a: Browser, answers: Record<string, StandInItem[]>, email = STUDENT_A) {
  const first = await a.check();
  assert.equal(first.error, null, `check failed: ${first.error}`);
  if (PAID) return;
  await standIn(ctx, email, answers);
  const second = await a.check();
  assert.equal(second.error, null, `check failed: ${second.error}`);
}

// ---- Finding dated items

export const EV = {
  hw1: /^Homework 1$/,
  hw2: /^Homework 2$/,
  hw3: /^Homework 3$/,
  hw4: /^Homework 4$/,
  hw5: /homework 5|hw ?5/i,
  midterm: /midterm/i,
  final: /final project|presentation/i,
  quiz1: /quiz 1/i,
  proposal: /proposal/i,
  diagnostic: /diagnostic/i,
};

export function find(events: any[], title: RegExp): any[] {
  return events.filter((e) => title.test(e.title));
}
export function one(events: any[], title: RegExp, what = String(title)): any {
  const hit = find(events, title);
  assert.equal(hit.length, 1, `expected exactly one dated item matching ${what}, found ${hit.length}: ${JSON.stringify(events.map((e) => `${e.title} ${e.date}`))}`);
  return hit[0];
}
/** What the Dates screen shows (web/src/Dates.tsx): everything except items the student removed. */
export const shownOnDates = (events: any[]) => events.filter((e) => e.user_status !== 'rejected');
/** The To review list. */
export const toReview = (events: any[]) => events.filter((e) => e.needs_review);
/** Bold "Date changed" (web/src/Dates.tsx dateMoved). */
export const dateChangedTag = (e: any) => Boolean(e.changed_at) && (!e.viewed_at || e.changed_at > e.viewed_at);
/** Bold "Updated" (a source was edited since last viewed). */
export const updatedTag = (e: any) => dateChangedTag(e) || (Boolean(e.source_edited_at) && (!e.viewed_at || e.source_edited_at > e.viewed_at));

// ---- Fake model

export type FakeModel = {
  /** Pass as ANTHROPIC_BASE_URL to ctx.restartServer, with EASEL_AUTO_EXTRACT: '1'. */
  url: string;
  /** The key each request was made with (x-api-key, or the bearer token), in order. */
  keys: string[];
  /** What to answer: the items for a prompt, an HTTP status to fail with, or a way of stopping without an answer. Default: no items. */
  answer: (prompt: string) => StandInItem[] | number | 'max_tokens' | 'refusal';
  close: () => Promise<void>;
};

/**
 * A stand-in for the model provider's address: a local HTTP server that answers the Messages API
 * the way the real one does, and records which key each request was made with. Unlike standIn()
 * it exercises the app's own request, key choice, retry and failure handling. Costs nothing.
 */
export async function startFakeModel(): Promise<FakeModel> {
  const fake: FakeModel = { url: '', keys: [], answer: () => [], close: async () => {} };
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (d) => (body += d));
    req.on('end', () => {
      fake.keys.push(String(req.headers['x-api-key'] ?? String(req.headers.authorization ?? '').replace(/^Bearer /, '')));
      const request = JSON.parse(body || '{}');
      const prompt = JSON.stringify(request.messages ?? '');
      const answer = fake.answer(prompt);
      if (typeof answer === 'number') {
        res.writeHead(answer, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message: 'fake model: told to fail' } }));
      }
      if (answer === 'max_tokens' || answer === 'refusal') {
        res.writeHead(200, { 'content-type': 'application/json' });
        const content = answer === 'max_tokens' ? [{ type: 'text', text: '{"items": [{"title": "Cut o' }] : [];
        return res.end(JSON.stringify({ id: 'msg_fake', type: 'message', role: 'assistant', model: request.model ?? 'fake', content, stop_reason: answer, stop_sequence: null, usage: { input_tokens: 100, output_tokens: 20 } }));
      }
      const items = answer.map((g) => ({
        title: g.title,
        type: g.type ?? 'assignment',
        date: g.date,
        time: g.time ?? null,
        end_time: g.end_time ?? null,
        quote: g.quote ?? g.title,
        confidence: g.confidence ?? 'high',
        priority: g.priority ?? 'medium',
        changes_earlier_date: g.changes_earlier_date ?? false,
        note: g.note ?? null,
      }));
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          id: 'msg_fake',
          type: 'message',
          role: 'assistant',
          model: request.model ?? 'fake',
          content: [{ type: 'text', text: JSON.stringify({ items }) }],
          stop_reason: 'end_turn',
          stop_sequence: null,
          usage: { input_tokens: 100, output_tokens: 20 },
        }),
      );
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  fake.url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  fake.close = () => new Promise<void>((r) => server.close(() => r()));
  return fake;
}
