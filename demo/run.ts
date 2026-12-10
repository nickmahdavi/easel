// Starts a self-contained demo: the replay Canvas and a separate Easel that
// reads from it, with its own database (easel_demo) and its own file store
// (data/demo/store). The real database and data folder are only read.
//
//   npm run demo                 start, keeping whatever the demo database holds
//   npm run demo -- --fresh      start from an empty demo database
//   npm run demo -- --verify     start fresh, import as a new account, compare the dates
//                                with the real database, then stop
//
// What the model already read is copied into the demo database (tables `texts`
// and `extraction_cache`, which are keyed by content, not by account), so a
// fresh import costs nothing and takes seconds. Anything new, such as an
// announcement posted with demo/teacher.ts, is read by the model live; that
// needs ANTHROPIC_API_KEY in the environment.

import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import postgres from 'postgres';
import { connect, migrate } from '../src/db.ts';
import { DEMO_TOKEN, startReplayCanvas } from './replay-canvas.ts';

const ROOT = resolve(import.meta.dirname, '..');
const REAL_URL = process.env.DATABASE_URL ?? 'postgres://easel:easel@localhost:5433/easel';
const DEMO_URL = REAL_URL.replace(/\/[^/]+$/, '/easel_demo');
const PORT = Number(process.env.DEMO_PORT ?? 4327);
const REPLAY_PORT = Number(process.env.REPLAY_PORT ?? 4410);
const BASE = `http://localhost:${PORT}`;
const flag = (name: string) => process.argv.includes(`--${name}`);
const verify = flag('verify');
const fresh = flag('fresh') || verify;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

if (REAL_URL === DEMO_URL) throw new Error('DATABASE_URL already points at easel_demo; point it at the real database.');
if (!existsSync(resolve(ROOT, 'data/demo/snapshot.json'))) {
  console.log('No snapshot yet; writing one from the real database.');
  await run(['demo/snapshot.ts']);
}

// ---- The demo database
{
  const admin = postgres(REAL_URL.replace(/\/[^/]+$/, '/postgres'), { onnotice: () => {} });
  if (fresh) await admin`DROP DATABASE IF EXISTS easel_demo WITH (FORCE)`;
  const [exists] = await admin`SELECT 1 FROM pg_database WHERE datname = 'easel_demo'`;
  if (!exists) await admin`CREATE DATABASE easel_demo`;
  await admin.end();

  const real = connect(REAL_URL);
  const demo = connect(DEMO_URL);
  await migrate(demo);
  const [{ n }] = await demo<{ n: number }[]>`SELECT count(*)::int AS n FROM extraction_cache`;
  if (n === 0) {
    const texts = await real`SELECT * FROM texts`;
    const cache = await real`SELECT prompt_hash, version, model, items, created_at, input_tokens, output_tokens FROM extraction_cache`;
    for (let i = 0; i < texts.length; i += 50) await demo`INSERT INTO texts ${demo(texts.slice(i, i + 50) as any)} ON CONFLICT DO NOTHING`;
    for (let i = 0; i < cache.length; i += 200) await demo`INSERT INTO extraction_cache ${demo(cache.slice(i, i + 200) as any)} ON CONFLICT DO NOTHING`;
    console.log(`Copied what was already read: ${texts.length} converted files, ${cache.length} model answers.`);
  }
  await real.end();
  await demo.end();
}

// ---- The two servers
const replay = await startReplayCanvas({ port: REPLAY_PORT });
const server = spawn(process.execPath, ['--env-file=.env', '--disable-warning=ExperimentalWarning', 'src/server.ts'], {
  cwd: ROOT,
  stdio: ['ignore', 'inherit', 'inherit'],
  env: {
    ...process.env,
    DATABASE_URL: DEMO_URL,
    EASEL_DATA_DIR: resolve(ROOT, 'data/demo/store'),
    CANVAS_BASE_URL: replay.url,
    PORT: String(PORT),
    EASEL_URL: BASE,
    EASEL_DEV_LOGIN: '1',
    EASEL_AUTO_EXTRACT: '1',
  },
});
const stop = async (code = 0) => {
  server.kill('SIGTERM');
  await replay.close();
  process.exit(code);
};
process.on('SIGINT', () => void stop());
process.on('SIGTERM', () => void stop());
server.on('exit', (code) => {
  if (code) console.error(`Easel stopped (${code}).`);
  void replay.close().then(() => process.exit(code ?? 0));
});

for (let i = 0; ; i++) {
  try {
    if ((await fetch(`${BASE}/auth/config`)).ok) break;
  } catch {}
  if (i > 200) throw new Error('Easel did not start.');
  await sleep(100);
}

if (!verify) {
  console.log(`
Demo is running.
  Easel:          ${BASE}   (sign in with any case.edu address; no password)
  Replay Canvas:  ${replay.url}   (${replay.courses().length} courses)
  Canvas token to paste in Settings:  ${DEMO_TOKEN}
  Play the teacher:  node demo/teacher.ts announce 393 "Title" "Message with a date"
                     node demo/teacher.ts due 393 "part of an assignment name" 2026-12-18 17:00
  Then press "Check Canvas now". Ctrl-C stops both servers.
`);
} else {
  // A new account connects Canvas; when the check finishes, its dates must be the real account's.
  let cookie = '';
  const call = async (method: string, path: string, body?: unknown) => {
    const res = await fetch(BASE + path, { method, headers: { cookie, ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
    for (const c of res.headers.getSetCookie()) if (c.startsWith('easel_session=')) cookie = c.split(';')[0];
    if (!res.ok) throw new Error(`${method} ${path}: ${res.status} ${await res.text()}`);
    return res.json() as Promise<any>;
  };
  const started = Date.now();
  await call('POST', '/auth/dev', { email: 'demo@case.edu' });
  await call('POST', '/api/canvas', { token: DEMO_TOKEN });
  for (;;) {
    const s = await call('GET', '/api/sync');
    if (!s.running) {
      if (s.error) throw new Error(`The check failed: ${s.error}`);
      console.log(`Import finished in ${((Date.now() - started) / 1000).toFixed(1)} s; ${s.unread} documents left unread.`);
      break;
    }
    await sleep(500);
  }

  const real = connect(REAL_URL);
  const demo = connect(DEMO_URL);
  const dates = (sql: postgres.Sql) => sql<{ k: string }[]>`
    SELECT c.code || ' | ' || e.title || ' | ' || e.date::text || ' | ' || coalesce(e.time, 'all day') AS k
    FROM events e JOIN courses c ON c.id = e.course_id WHERE NOT e.gone ORDER BY 1`;
  const counts = (sql: postgres.Sql) => sql<{ kind: string; n: number }[]>`SELECT kind, count(*)::int AS n FROM sources WHERE deleted_at IS NULL GROUP BY kind ORDER BY kind`;
  const [a, b, ca, cb] = [await dates(real), await dates(demo), await counts(real), await counts(demo)];
  const [usage] = await demo`SELECT count(*)::int AS n FROM extraction_cache WHERE user_id IS NOT NULL`;
  await real.end();
  await demo.end();

  const A = new Set(a.map((r) => r.k));
  const B = new Set(b.map((r) => r.k));
  const missing = [...A].filter((k) => !B.has(k));
  const extra = [...B].filter((k) => !A.has(k));
  const show = (rows: { kind: string; n: number }[]) => rows.map((r) => `${r.n} ${r.kind}`).join(', ');
  console.log(`Items, real:   ${show(ca)}`);
  console.log(`Items, replay: ${show(cb)}`);
  console.log(`Dates: ${A.size} in the real database, ${B.size} after importing from the replay. Read by the model during this import: ${usage.n} documents.`);
  if (missing.length) console.log(`Missing from the replay import:\n  ${missing.join('\n  ')}`);
  if (extra.length) console.log(`Only in the replay import:\n  ${extra.join('\n  ')}`);
  if (!missing.length && !extra.length) console.log('Same dates, same titles, same times.');
  await stop(missing.length || extra.length ? 1 : 0);
}

function run(args: string[]) {
  return new Promise<void>((done, fail) => {
    spawn(process.execPath, ['--env-file=.env', '--disable-warning=ExperimentalWarning', ...args], { cwd: ROOT, stdio: 'inherit' }).on('exit', (code) => (code ? fail(new Error(`${args[0]} failed`)) : done()));
  });
}
