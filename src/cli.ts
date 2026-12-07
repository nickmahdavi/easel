import { Canvas } from './canvas.ts';
import { openDb } from './db.ts';
import { convertAll } from './convert.ts';
import { extractAll } from './extract.ts';
import { reconcile } from './reconcile.ts';
import { sync } from './sync.ts';

const db = openDb();
const cmd = process.argv[2];

if (cmd === 'sync') {
  const { CANVAS_BASE_URL, CANVAS_TOKEN } = process.env;
  if (!CANVAS_BASE_URL || !CANVAS_TOKEN) {
    console.error('Set CANVAS_BASE_URL and CANVAS_TOKEN in .env');
    process.exit(1);
  }
  const started = Date.now();
  const result = await sync(db, new Canvas(CANVAS_BASE_URL, CANVAS_TOKEN));

  console.log();
  const rows: Record<string, string | number>[] = [];
  for (const c of result.courses) {
    for (const [kind, s] of Object.entries(c.kinds)) {
      rows.push({ course: c.course, kind, new: s.new, changed: s.changed, unchanged: s.unchanged, deleted: s.deleted });
    }
  }
  console.table(rows);
  for (const c of result.courses) {
    for (const u of c.unavailable) console.log(`  [unavailable] ${c.course} ${u}`);
    for (const e of c.errors) console.log(`  [error] ${c.course} ${e}`);
  }
  console.log(`\nsync #${result.syncId}: ${result.requests} requests in ${((Date.now() - started) / 1000).toFixed(1)}s`);
} else if (cmd === 'convert') {
  const { converted, tally } = await convertAll(db);
  console.log(`converted ${converted} files`);
  console.table(tally);
} else if (cmd === 'extract') {
  // `extract 20` runs only the first 20 pending sources (a pilot).
  const limit = Number(process.argv[3]) || undefined;
  const r = await extractAll(db, { limit });
  console.log(`\n${r.ran} of ${r.considered} pending sources read with ${r.model}; ${r.skippedNoDates} skipped (no dates in text); ${r.failed} failed`);
  for (const f of r.skippedReference) console.log(`  skipped as a reference document: ${f}`);
  console.log(`${r.items} dated items found. ${r.usage.requests} requests, ${r.usage.input} input + ${r.usage.output} output tokens`);
} else if (cmd === 'reconcile') {
  console.log(reconcile(db));
} else if (cmd === 'status') {
  console.log('Sources by course and kind');
  console.table(
    db.prepare(`
      SELECT c.code AS course, s.kind, count(*) AS live,
             (SELECT count(*) FROM revisions r JOIN sources s2 ON s2.id = r.source_id
               WHERE s2.course_id = s.course_id AND s2.kind = s.kind) AS revisions
      FROM sources s JOIN courses c ON c.id = s.course_id
      WHERE s.deleted_at IS NULL GROUP BY s.course_id, s.kind ORDER BY c.code, s.kind`).all(),
  );
  console.log('Files by type');
  console.table(
    db.prepare(`
      SELECT json_extract(r.content, '$.content_type') AS type, count(*) AS files,
             round(sum(json_extract(r.content, '$.size')) / 1048576.0, 1) AS mb,
             sum(r.blob_sha IS NULL) AS not_downloaded
      FROM sources s JOIN revisions r ON r.id = s.current_revision_id
      WHERE s.kind = 'file' AND s.deleted_at IS NULL GROUP BY 1 ORDER BY 2 DESC`).all(),
  );
  console.log('Last 5 syncs');
  console.table(
    db.prepare(`
      SELECT y.id, y.started_at, y.finished_at,
             (SELECT count(*) FROM revisions r WHERE r.sync_id = y.id) AS revisions_written
      FROM sync_runs y ORDER BY y.id DESC LIMIT 5`).all(),
  );
} else {
  console.error('usage: cli.ts sync | convert | extract [limit] | reconcile | status');
  process.exit(1);
}
