// One-off: copy the single-user SQLite database (data/easel.db) into Postgres
// under one account, so nothing has to be downloaded or read by the model again.
//   node --env-file=.env src/import-sqlite.ts <email>
// Safe to delete once the SQLite file is gone.

import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { connect, migrate } from './db.ts';
import { DATA_DIR } from './files.ts';
import { EXTRACTOR_VERSION, pendingJobs, promptHash } from './extract.ts';
import { reconcile } from './reconcile.ts';
import { encrypt } from './secrets.ts';

const email = process.argv[2]?.toLowerCase();
const file = join(DATA_DIR, 'easel.db');
if (!email || !existsSync(file)) {
  console.error(email ? `No ${file}` : 'usage: import-sqlite.ts <email>');
  process.exit(1);
}

const old = new DatabaseSync(file, { readOnly: true });
const all = (q: string) => old.prepare(q).all() as any[];
const sql = connect();
await migrate(sql);
const iso = (v: string | null) => (v ? new Date(v).toISOString() : null);

const token = process.env.CANVAS_TOKEN;
const [{ id: userId }] = await sql`
  INSERT INTO users (email, canvas_base_url, canvas_token_enc) VALUES (${email}, ${process.env.CANVAS_BASE_URL ?? null}, ${token ? encrypt(token) : null})
  ON CONFLICT (email) DO UPDATE SET canvas_token_enc = coalesce(excluded.canvas_token_enc, users.canvas_token_enc) RETURNING id`;
if ((await sql`SELECT 1 FROM courses WHERE user_id = ${userId} LIMIT 1`).length) {
  console.error(`${email} already has data; not importing twice.`);
  await sql.end();
  process.exit(1);
}

const pending = await sql.begin(async (tx) => {
  const courseId = new Map<number, number>();
  for (const c of all('SELECT * FROM courses')) {
    const raw = JSON.parse(c.raw);
    const [row] = await tx`
      INSERT INTO courses (user_id, canvas_id, code, name, term, time_zone, enabled, raw, first_seen_at, last_seen_at)
      VALUES (${userId}, ${c.id}, ${c.code}, ${c.name}, ${c.term}, ${raw.time_zone ?? 'America/New_York'}, ${Boolean(c.enabled)}, ${tx.json(raw)}, ${iso(c.first_seen_at)}, ${iso(c.last_seen_at)}) RETURNING id`;
    courseId.set(c.id, row.id);
  }

  const syncId = new Map<number, number>();
  for (const y of all('SELECT * FROM sync_runs ORDER BY id')) {
    const [row] = await tx`INSERT INTO sync_runs (user_id, started_at, finished_at, stats) VALUES (${userId}, ${iso(y.started_at)}, ${iso(y.finished_at)}, ${y.stats ? tx.json(JSON.parse(y.stats)) : null}) RETURNING id`;
    syncId.set(y.id, row.id);
  }

  const sourceId = new Map<number, number>();
  for (const s of all('SELECT * FROM sources ORDER BY id')) {
    const [row] = await tx`
      INSERT INTO sources (user_id, course_id, key, kind, canvas_id, title, html_url, state, first_seen_at, last_seen_at, last_seen_sync, deleted_at)
      VALUES (${userId}, ${courseId.get(s.course_id)!}, ${s.key}, ${s.kind}, ${s.canvas_id}, ${s.title}, ${s.html_url}, ${s.state ? tx.json(JSON.parse(s.state)) : null},
              ${iso(s.first_seen_at)}, ${iso(s.last_seen_at)}, ${syncId.get(s.last_seen_sync) ?? 0}, ${iso(s.deleted_at)}) RETURNING id`;
    sourceId.set(s.id, row.id);
  }

  const revisionId = new Map<number, number>();
  for (const r of all('SELECT * FROM revisions ORDER BY id')) {
    const [row] = await tx`
      INSERT INTO revisions (source_id, sync_id, hash, content, blob_sha, canvas_updated_at, fetched_at)
      VALUES (${sourceId.get(r.source_id)!}, ${syncId.get(r.sync_id) ?? 0}, ${r.hash}, ${tx.json(JSON.parse(r.content))}, ${r.blob_sha}, ${iso(r.canvas_updated_at)}, ${iso(r.fetched_at)}) RETURNING id`;
    revisionId.set(r.id, row.id);
  }
  for (const s of all('SELECT id, current_revision_id FROM sources WHERE current_revision_id IS NOT NULL')) {
    await tx`UPDATE sources SET current_revision_id = ${revisionId.get(s.current_revision_id)!} WHERE id = ${sourceId.get(s.id)!}`;
  }

  for (const r of all('SELECT * FROM refs')) await tx`INSERT INTO refs (user_id, from_key, to_key) VALUES (${userId}, ${r.from_key}, ${r.to_key}) ON CONFLICT DO NOTHING`;
  for (const t of all('SELECT * FROM texts')) {
    await tx`INSERT INTO texts (blob_sha, text, method, pages, error, converted_at) VALUES (${t.blob_sha}, ${t.text?.replaceAll('\u0000', '') ?? null}, ${t.method}, ${t.pages}, ${t.error}, ${iso(t.converted_at)}) ON CONFLICT DO NOTHING`;
  }

  // Extraction results are not copied straight across: they are put in the
  // prompt cache, and a normal extraction run then applies them at no cost.
  // That needs the prompt each one was produced from, which is rebuilt below.
  const items = new Map<number, any[]>();
  for (const x of all('SELECT * FROM extractions ORDER BY id')) {
    const list = items.get(revisionId.get(x.revision_id)!) ?? [];
    list.push({ title: x.title, type: x.type, date: x.date, time: x.time, end_time: x.end_time, quote: x.quote, confidence: x.confidence, priority: x.priority, changes_earlier_date: Boolean(x.changes_earlier_date), note: x.note });
    items.set(revisionId.get(x.revision_id)!, list);
  }
  const ok = new Set(all("SELECT revision_id FROM extraction_runs WHERE status = 'ok'").map((r) => revisionId.get(r.revision_id)!));
  console.log(`copied ${courseId.size} courses, ${sourceId.size} sources, ${revisionId.size} revisions`);
  return { items, ok };
});

// Rebuild each prompt from the imported data and file the old answer under it.
const { jobs } = await pendingJobs(sql, userId);
let cached = 0;
for (const job of jobs) {
  if (!pending.ok.has(job.revisionId) || job.chunks.length !== 1) continue; // multi-part answers cannot be split back up
  await sql`INSERT INTO extraction_cache (prompt_hash, version, model, items) VALUES (${promptHash(job, 0)}, ${EXTRACTOR_VERSION}, 'claude-opus-5-5', ${sql.json(pending.items.get(job.revisionId) ?? [])}) ON CONFLICT DO NOTHING`;
  cached++;
}
console.log(`${cached} of ${jobs.length} pending extractions are in the cache; run \`npm run cli -- extract --dry-run\`, then \`extract\`, to apply them`);
console.log(await reconcile(sql, userId));
await sql.end();
