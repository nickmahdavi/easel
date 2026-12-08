// Command line: run pipeline stages for one user, and a few admin chores.
//   node src/cli.ts <command> [--user someone@case.edu] [args]
// With one user in the database, --user can be left out.

import { Canvas } from './canvas.ts';
import { convertAll } from './convert.ts';
import { connect, migrate, type Sql } from './db.ts';
import { extractAll, pendingJobs } from './extract.ts';
import { reconcile } from './reconcile.ts';
import { decrypt, encrypt } from './secrets.ts';
import { sync } from './sync.ts';

const args = process.argv.slice(2);
const flag = (name: string) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args.splice(i, 2)[1] : undefined;
};
const userArg = flag('user');
const [cmd, ...rest] = args;

const sql = connect();
await migrate(sql);

async function userId(db: Sql): Promise<number> {
  const users = userArg ? await db<{ id: number }[]>`SELECT id FROM users WHERE email = ${userArg.toLowerCase()}` : await db<{ id: number }[]>`SELECT id FROM users ORDER BY id`;
  if (users.length === 1) return users[0].id;
  throw new Error(userArg ? `No user ${userArg}` : users.length ? 'More than one user: pass --user <email>' : 'No users yet. Sign in once, or run: cli.ts add-user <email>');
}

try {
  if (cmd === 'add-user') {
    // Creates an account without signing in, and stores CANVAS_TOKEN from the environment for it if set.
    const email = rest[0]?.toLowerCase();
    if (!email) throw new Error('usage: add-user <email>');
    const token = process.env.CANVAS_TOKEN;
    const [u] = await sql`
      INSERT INTO users (email, canvas_base_url, canvas_token_enc) VALUES (${email}, ${process.env.CANVAS_BASE_URL ?? null}, ${token ? encrypt(token) : null})
      ON CONFLICT (email) DO UPDATE SET canvas_token_enc = coalesce(excluded.canvas_token_enc, users.canvas_token_enc) RETURNING id`;
    console.log(`user ${u.id}: ${email}${token ? ' (Canvas token stored)' : ''}`);
  } else if (cmd === 'rename-user') {
    const [from, to] = rest.map((e) => e?.toLowerCase());
    if (!from || !to) throw new Error('usage: rename-user <old email> <new email>');
    const done = await sql`UPDATE users SET email = ${to}, google_sub = NULL WHERE email = ${from}`;
    console.log(done.count ? `${from} is now ${to}` : `No user ${from}`);
  } else if (cmd === 'make-admin') {
    const done = await sql`UPDATE users SET is_admin = true WHERE email = ${rest[0]?.toLowerCase() ?? ''}`;
    console.log(done.count ? `${rest[0]} is an administrator` : `No user ${rest[0]}`);
  } else if (cmd === 'sync') {
    const uid = await userId(sql);
    const [u] = await sql`SELECT canvas_token_enc FROM users WHERE id = ${uid}`;
    if (!u.canvas_token_enc) throw new Error('This user has no Canvas token. Add one in Settings, or run add-user with CANVAS_TOKEN set.');
    const started = Date.now();
    const result = await sync(sql, uid, new Canvas(process.env.CANVAS_BASE_URL ?? 'https://canvas.case.edu', decrypt(u.canvas_token_enc)));
    const rows: Record<string, string | number>[] = [];
    for (const c of result.courses) for (const [kind, s] of Object.entries(c.kinds)) rows.push({ course: c.course, kind, ...s });
    console.table(rows);
    for (const c of result.courses) {
      for (const u of c.unavailable) console.log(`  [unavailable] ${c.course} ${u}`);
      for (const e of c.errors) console.log(`  [error] ${c.course} ${e}`);
    }
    console.log(`\nsync #${result.syncId}: ${result.requests} requests in ${((Date.now() - started) / 1000).toFixed(1)}s`);
  } else if (cmd === 'convert') {
    const { converted, tally } = await convertAll(sql);
    console.log(`converted ${converted} files`);
    console.table(tally);
  } else if (cmd === 'extract') {
    // `extract --dry-run` shows what would be sent without calling the model. `extract 20` reads only the first 20.
    const uid = await userId(sql);
    if (rest.includes('--dry-run')) {
      const { jobs, skips } = await pendingJobs(sql, uid);
      const chars = jobs.reduce((n, j) => n + j.chunks.join('').length, 0);
      console.log(`${jobs.length} sources would be read (about ${Math.round(chars / 3.5 / 1000)}k tokens of text, plus about 2k per request); ${skips.length} would be skipped. Cached results are free.`);
    } else {
      // `extract --cached-only` applies answers already in the cache and never calls the model.
      const r = await extractAll(sql, uid, { limit: Number(rest[0]) || undefined, cachedOnly: rest.includes('--cached-only') });
      for (const s of r.skipped.filter((s) => s.status === 'reference_document')) console.log(`  skipped as a reference document: ${s.label}`);
      console.log(`\n${r.ran - r.waiting - r.failed} of ${r.considered} pending sources read; ${r.skipped.length} skipped; ${r.failed} failed${r.waiting ? `; ${r.waiting} not in the cache, left for a paid run` : ''}`);
      console.log(`${r.items} dated items. ${r.usage.requests} model requests (${r.usage.input} input + ${r.usage.output} output tokens, ${r.model}); ${r.usage.cached} answered from cache`);
    }
  } else if (cmd === 'reconcile') {
    console.log(await reconcile(sql, await userId(sql)));
  } else if (cmd === 'status') {
    const uid = await userId(sql);
    console.table(
      await sql`SELECT c.code AS course, s.kind, count(*)::int AS live FROM sources s JOIN courses c ON c.id = s.course_id
                WHERE s.user_id = ${uid} AND s.deleted_at IS NULL GROUP BY c.code, s.kind ORDER BY c.code, s.kind`,
    );
    console.table(
      await sql`SELECT count(*)::int AS events, count(*) FILTER (WHERE on_calendar)::int AS on_calendar, count(*) FILTER (WHERE needs_review)::int AS to_review
                FROM event_view WHERE user_id = ${uid} AND NOT gone`,
    );
    console.table(await sql`SELECT id, started_at, finished_at FROM sync_runs WHERE user_id = ${uid} ORDER BY id DESC LIMIT 5`);
  } else {
    console.error('usage: cli.ts add-user <email> | rename-user <old> <new> | make-admin <email> | sync | convert | extract [n | --dry-run | --cached-only] | reconcile | status   [--user <email>]');
    process.exitCode = 1;
  }
} catch (err) {
  console.error((err as Error).message);
  process.exitCode = 1;
} finally {
  await sql.end();
}
