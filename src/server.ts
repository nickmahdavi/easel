// Read-only JSON API over the local store, for the web UI.
// Also serves the built UI from web/dist when it exists.

import { createReadStream, existsSync, statSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { extname, join, normalize, resolve } from 'node:path';
import { Canvas } from './canvas.ts';
import { convertAll } from './convert.ts';
import { openDb } from './db.ts';
import { extractAll, pendingJobs } from './extract.ts';
import { buildFeed, EVENT_VIEW, feedToken } from './ical.ts';
import { reconcile } from './reconcile.ts';
import { blobPath, sync } from './sync.ts';
import { toUtc } from './time.ts';

const PORT = Number(process.env.PORT ?? 4317);
const DIST = resolve(import.meta.dirname, '..', 'web', 'dist');
const db = openDb();

const json = (res: ServerResponse, body: unknown, status = 200) => {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
};
const parse = (s: unknown) => (typeof s === 'string' ? JSON.parse(s) : null);

// ---- Sync, triggered from the UI. One at a time.
let syncing: { startedAt: string; course: string | null } | null = null;
let lastSyncError: string | null = null;
function startSync() {
  if (syncing) return;
  const { CANVAS_BASE_URL, CANVAS_TOKEN } = process.env;
  if (!CANVAS_BASE_URL || !CANVAS_TOKEN) {
    lastSyncError = 'CANVAS_BASE_URL and CANVAS_TOKEN are not set in .env';
    return;
  }
  syncing = { startedAt: new Date().toISOString(), course: null };
  lastSyncError = null;
  sync(db, new Canvas(CANVAS_BASE_URL, CANVAS_TOKEN), (line) => {
    if (syncing && line.startsWith('- ') && !line.includes('skipping')) syncing.course = line.slice(2);
  })
    .then(async () => {
      if (syncing) syncing.course = 'new files';
      await convertAll(db, () => {});
      // Reading documents with the model costs money, so it only runs here when switched on.
      if (process.env.EASEL_AUTO_EXTRACT === '1') await extractAll(db, { log: () => {} });
      reconcile(db);
    })
    .catch((err) => (lastSyncError = (err as Error).message))
    .finally(() => (syncing = null));
}

/** Sources that changed since the model last read them. */
function unreadCount() {
  db.exec('BEGIN');
  try {
    return pendingJobs(db).jobs.length;
  } finally {
    db.exec('ROLLBACK'); // pendingJobs records skips; a status check should not write
  }
}
const syncStatus = () => ({
  running: Boolean(syncing),
  course: syncing?.course ?? null,
  error: lastSyncError,
  unread: syncing ? 0 : unreadCount(),
  autoExtract: process.env.EASEL_AUTO_EXTRACT === '1',
  last: db.prepare('SELECT id, started_at, finished_at FROM sync_runs WHERE finished_at IS NOT NULL ORDER BY id DESC LIMIT 1').get() ?? null,
});

// ---- Queries
function courses() {
  const counts = db
    .prepare('SELECT course_id, kind, count(*) AS n FROM sources WHERE deleted_at IS NULL GROUP BY course_id, kind')
    .all() as { course_id: number; kind: string; n: number }[];
  return (db.prepare('SELECT id, code, name, term, enabled FROM courses ORDER BY enabled DESC, code').all() as any[]).map((c) => ({
    ...c,
    counts: Object.fromEntries(counts.filter((k) => k.course_id === c.id).map((k) => [k.kind, k.n])),
  }));
}

function sources(courseId: number) {
  const rows = db
    .prepare(
      `SELECT s.id, s.key, s.kind, s.title, s.html_url, s.state, s.deleted_at, s.first_seen_at,
              r.content, r.blob_sha,
              (SELECT count(*) FROM revisions x WHERE x.source_id = s.id) AS revisions
       FROM sources s JOIN revisions r ON r.id = s.current_revision_id
       WHERE s.course_id = ?`,
    )
    .all(courseId) as any[];
  return rows.map(({ content, state, ...s }) => {
    const c = parse(content) ?? {};
    const sub = parse(state)?.submission;
    return {
      ...s,
      // Just enough of the content to sort and label a list row.
      date: c.due_at ?? c.posted_at ?? c.start_at ?? null,
      content_type: c.content_type ?? null,
      size: c.size ?? null,
      submission: sub ? { workflow_state: sub.workflow_state, submitted_at: sub.submitted_at, late: sub.late, missing: sub.missing } : null,
    };
  });
}

function source(id: number) {
  const s = db.prepare('SELECT s.*, c.code AS course_code FROM sources s JOIN courses c ON c.id = s.course_id WHERE s.id = ?').get(id) as any;
  if (!s) return null;
  const revisions = (db.prepare('SELECT id, sync_id, content, blob_sha, canvas_updated_at, fetched_at FROM revisions WHERE source_id = ? ORDER BY id DESC').all(id) as any[]).map(
    (r) => ({ ...r, content: parse(r.content) }),
  );
  const link = 'SELECT s.id, s.key, s.kind, s.title, s.deleted_at FROM refs JOIN sources s ON s.key = ';
  return {
    ...s,
    state: parse(s.state),
    revisions,
    linksTo: db.prepare(link + 'refs.to_key WHERE refs.from_key = ? ORDER BY s.title').all(s.key),
    linkedFrom: db.prepare(link + 'refs.from_key WHERE refs.to_key = ? ORDER BY s.title').all(s.key),
  };
}

/** Everything that happened after a course's first sync: edits, additions, removals. */
function changes() {
  return db
    .prepare(
      `WITH base AS (
         SELECT s.course_id, min(r.sync_id) AS first_sync
         FROM revisions r JOIN sources s ON s.id = r.source_id GROUP BY s.course_id)
       SELECT * FROM (
         SELECT CASE WHEN r.id = (SELECT min(id) FROM revisions x WHERE x.source_id = s.id) THEN 'added' ELSE 'changed' END AS type,
                r.fetched_at AS at, s.id, s.kind, s.title, s.course_id, r.id AS revision_id
         FROM revisions r JOIN sources s ON s.id = r.source_id JOIN base b ON b.course_id = s.course_id
         WHERE r.sync_id > b.first_sync
         UNION ALL
         SELECT 'removed', s.deleted_at, s.id, s.kind, s.title, s.course_id, NULL
         FROM sources s WHERE s.deleted_at IS NOT NULL)
       ORDER BY at DESC LIMIT 500`,
    )
    .all();
}

// ---- Events
const EVIDENCE = `
  SELECT v.event_id, v.from_canvas, v.title, v.date, v.time, v.confidence, v.quote, v.note, v.changes_earlier_date, v.source_date,
         s.id AS source_id, s.kind AS source_kind, s.title AS source_title, s.state
  FROM event_evidence v JOIN sources s ON s.id = v.source_id`;

function events() {
  // The student's own status comes from the Canvas assignment behind the event, when there is one.
  const submissions = new Map<number, any>();
  for (const v of db.prepare(`${EVIDENCE} WHERE v.from_canvas = 1`).all() as any[]) {
    const sub = parse(v.state)?.submission;
    if (sub) submissions.set(v.event_id, { submitted: Boolean(sub.submitted_at), graded: sub.workflow_state === 'graded', late: Boolean(sub.late), missing: Boolean(sub.missing) });
  }
  const counts = new Map((db.prepare('SELECT event_id, count(*) AS n FROM event_evidence GROUP BY event_id').all() as any[]).map((r) => [r.event_id, r.n]));
  return (db.prepare(`SELECT * FROM (${EVENT_VIEW}) WHERE gone = 0 OR user_status = 'confirmed' ORDER BY date, time`).all() as any[]).map((e) => ({
    ...withInstant(e),
    sources: counts.get(e.id) ?? 0,
    submission: submissions.get(e.id) ?? null,
  }));
}

function event(id: number) {
  const e = db.prepare(`SELECT * FROM (${EVENT_VIEW}) WHERE id = ?`).get(id) as any;
  if (!e) return null;
  const evidence = (db.prepare(`${EVIDENCE} WHERE v.event_id = ? ORDER BY v.from_canvas DESC, v.source_date DESC`).all(id) as any[]).map(({ state, ...v }) => v);
  return { ...withInstant(e), evidence };
}

/** Adds the UTC instant of a timed event, so the browser can show it in its own time zone. */
function withInstant(e: any) {
  return { ...e, starts_at: e.time ? toUtc(e.date, e.time, e.time_zone ?? 'America/New_York').toISOString() : null };
}

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const TIME = /^([01]\d|2[0-3]):[0-5]\d$/;

/** The user's decision about an event. Only these fields can be written. */
function updateEvent(id: number, body: any) {
  if (!db.prepare('SELECT 1 FROM events WHERE id = ?').get(id)) return null;
  const set: string[] = [];
  const values: (string | null)[] = [];
  const put = (column: string, value: string | null) => (set.push(`${column} = ?`), values.push(value));
  if ('status' in body) {
    if (![null, 'confirmed', 'rejected'].includes(body.status)) throw new Error('status must be confirmed, rejected or null');
    put('user_status', body.status);
  }
  if ('title' in body) put('user_title', body.title ? String(body.title).slice(0, 200) : null);
  if ('date' in body) {
    if (body.date !== null && !DATE.test(body.date)) throw new Error('date must be YYYY-MM-DD');
    put('user_date', body.date);
  }
  if ('time' in body) {
    // null: use what the sources say. '': all day. 'HH:MM': that time.
    if (body.time !== null && body.time !== '' && !TIME.test(body.time)) throw new Error('time must be HH:MM');
    put('user_time', body.time);
  }
  if (body.viewed) put('viewed_at', new Date().toISOString());
  if (set.some((s) => !s.startsWith('viewed_at'))) put('updated_at', new Date().toISOString());
  if (set.length) db.prepare(`UPDATE events SET ${set.join(', ')} WHERE id = ?`).run(...values, id);
  return event(id);
}

async function readJson(req: IncomingMessage): Promise<any> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 64 * 1024) throw new Error('Request too large');
    chunks.push(chunk);
  }
  return chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
}

const appUrl = () => process.env.EASEL_URL ?? `http://localhost:${PORT}`;
const feedInfo = (rotate = false) => ({ url: `${appUrl()}/feed/${feedToken(db, rotate)}.ics` });

function sendBlob(res: ServerResponse, sha: string) {
  if (!/^[0-9a-f]{64}$/.test(sha) || !existsSync(blobPath(sha))) return json(res, { error: 'File not stored' }, 404);
  const row = db.prepare('SELECT content FROM revisions WHERE blob_sha = ? LIMIT 1').get(sha) as any;
  const c = parse(row?.content) ?? {};
  // Only types a browser can show safely are served inline; everything else downloads.
  const inline = /^(application\/pdf|image\/(png|jpeg|gif|webp)|text\/plain)$/.test(c.content_type ?? '');
  res.writeHead(200, {
    'content-type': inline ? c.content_type : 'application/octet-stream',
    'content-length': statSync(blobPath(sha)).size,
    'content-disposition': `${inline ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(c.name ?? sha)}`,
    'x-content-type-options': 'nosniff',
  });
  createReadStream(blobPath(sha)).pipe(res);
}

const MIME: Record<string, string> = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.woff2': 'font/woff2' };
function sendStatic(res: ServerResponse, path: string) {
  let file = normalize(join(DIST, path));
  if (!file.startsWith(DIST) || !existsSync(file) || statSync(file).isDirectory()) file = join(DIST, 'index.html');
  if (!existsSync(file)) return json(res, { error: 'UI not built. Run `npm run dev`, or `npm run build` first.' }, 404);
  res.writeHead(200, { 'content-type': MIME[extname(file)] ?? 'application/octet-stream' });
  createReadStream(file).pipe(res);
}

createServer(async (req, res) => {
  const url = new URL(req.url ?? '/', 'http://localhost');
  const p = url.pathname;
  let m: RegExpExecArray | null;
  try {
    if (p === '/api/sync' && req.method === 'POST') {
      startSync();
      return json(res, syncStatus());
    }
    if (p === '/api/feed/rotate' && req.method === 'POST') return json(res, feedInfo(true));
    if ((m = /^\/api\/events\/(\d+)$/.exec(p)) && req.method === 'POST') {
      let updated;
      try {
        updated = updateEvent(Number(m[1]), await readJson(req));
      } catch (err) {
        return json(res, { error: (err as Error).message }, 400);
      }
      return updated ? json(res, updated) : json(res, { error: 'Not found' }, 404);
    }
    if (req.method !== 'GET') return json(res, { error: 'Method not allowed' }, 405);
    if (p === '/api/sync') return json(res, syncStatus());
    if (p === '/api/courses') return json(res, courses());
    if (p === '/api/changes') return json(res, changes());
    if (p === '/api/events') return json(res, events());
    if (p === '/api/feed') return json(res, feedInfo());
    if ((m = /^\/api\/events\/(\d+)$/.exec(p))) {
      const e = event(Number(m[1]));
      return e ? json(res, e) : json(res, { error: 'Not found' }, 404);
    }
    if ((m = /^\/feed\/([0-9a-f]+)\.ics$/.exec(p))) {
      if (m[1] !== feedToken(db)) return json(res, { error: 'This calendar link is no longer valid' }, 404);
      res.writeHead(200, { 'content-type': 'text/calendar; charset=utf-8', 'cache-control': 'no-cache' });
      return res.end(buildFeed(db, appUrl()));
    }
    if ((m = /^\/api\/courses\/(\d+)\/sources$/.exec(p))) return json(res, sources(Number(m[1])));
    if ((m = /^\/api\/sources\/(\d+)$/.exec(p))) {
      const s = source(Number(m[1]));
      return s ? json(res, s) : json(res, { error: 'Not found' }, 404);
    }
    if ((m = /^\/api\/blobs\/([0-9a-f]+)$/.exec(p))) return sendBlob(res, m[1]);
    if (p.startsWith('/api/')) return json(res, { error: 'Not found' }, 404);
    return sendStatic(res, p);
  } catch (err) {
    console.error(err);
    return json(res, { error: (err as Error).message }, 500);
  }
}).listen(PORT, '127.0.0.1', () => console.log(`Easel API on http://localhost:${PORT}`));
