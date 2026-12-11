// HTTP server: sign-in, the JSON API, stored files, calendar feeds, and the built UI.
// Every /api route runs as the signed-in user and only ever touches that user's rows.

import { createReadStream, existsSync, statSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { extname, join, normalize, resolve } from 'node:path';
import { AuthError, config, currentUser, deleteAccount, devLogin, endSession, googleCallback, googleRedirect, startSession, type User } from './auth.ts';
import { Canvas, CanvasError } from './canvas.ts';
import { connect, migrate } from './db.ts';
import { EXTRACTOR_VERSION, HOST_DAILY_TOKENS, hostTokensToday } from './extract.ts';
import { buildFeed, feedToken, userForFeedToken } from './ical.ts';
import { runPipeline } from './pipeline.ts';
import { checkSecret, decrypt, encrypt } from './secrets.ts';
import { blobPath, hasBlob } from './files.ts';
import { isDate, isTime, toUtc } from './time.ts';

const PORT = Number(process.env.PORT ?? 4317);
const HOST = process.env.HOST ?? '127.0.0.1';
const DIST = resolve(import.meta.dirname, '..', 'web', 'dist');
const CANVAS_BASE_URL = process.env.CANVAS_BASE_URL ?? 'https://canvas.case.edu';
const SYNC_EVERY_MS = Number(process.env.EASEL_SYNC_MINUTES ?? 45) * 60_000;
/** How many users' scheduled checks may run at once. */
const SYNC_PARALLEL = 3;

// Without a usable EASEL_SECRET nothing can be encrypted, and the first student to connect Canvas
// would get an error. Better to refuse to start, and say why.
try {
  checkSecret();
} catch (err) {
  console.error(`Easel cannot start: ${(err as Error).message}`);
  process.exit(1);
}

const sql = connect();
await migrate(sql);

// Development sign-in lets anyone in the domain sign in without a password, so a production server never honours it.
if (process.env.EASEL_DEV_LOGIN === '1' && process.env.NODE_ENV === 'production') console.warn('EASEL_DEV_LOGIN=1 is ignored because NODE_ENV is production: development sign-in stays off.');

class HttpError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}
const notFound = () => new HttpError(404, 'Not found');

const json = (res: ServerResponse, body: unknown, status = 200) => {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
};

async function readJson(req: IncomingMessage): Promise<any> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 64 * 1024) throw new HttpError(413, 'Request too large');
    chunks.push(chunk);
  }
  if (!chunks.length) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new HttpError(400, 'Request body is not valid JSON');
  }
}

// ---- Syncing. One run per user at a time; state is in memory because there is one server process.

const syncing = new Map<number, { step: string | null }>();
const syncErrors = new Map<number, string>();

async function canvasFor(userId: number): Promise<Canvas | null> {
  const [u] = await sql<{ canvas_token_enc: string | null }[]>`SELECT canvas_token_enc FROM users WHERE id = ${userId}`;
  return u?.canvas_token_enc ? new Canvas(CANVAS_BASE_URL, decrypt(u.canvas_token_enc)) : null;
}

async function startSync(userId: number): Promise<void> {
  if (syncing.has(userId)) return;
  // Marked as running before anything is awaited, so a second request arriving meanwhile
  // (a double click, or the schedule and the button together) finds the check already under way.
  const state = { step: null as string | null };
  syncing.set(userId, state);
  let canvas: Canvas | null;
  try {
    canvas = await canvasFor(userId);
  } catch (err) {
    syncing.delete(userId);
    throw err;
  }
  if (!canvas) {
    syncing.delete(userId);
    syncErrors.set(userId, 'Connect your Canvas account first.');
    return;
  }
  syncErrors.delete(userId);
  runPipeline(sql, userId, canvas, (step) => (state.step = step))
    .then(() => sql`UPDATE users SET canvas_error = NULL WHERE id = ${userId}`)
    .catch(async (err) => {
      const rejected = err instanceof CanvasError && err.status === 401;
      const message = rejected ? 'Canvas no longer accepts your access token. Add a new one in Settings.' : (err as Error).message;
      syncErrors.set(userId, message);
      if (rejected) await sql`UPDATE users SET canvas_error = ${message} WHERE id = ${userId}`;
    })
    .finally(() => syncing.delete(userId));
}

/**
 * Sources whose current version the model has not read but still may. A plain count: every
 * check records the documents that need no reading, so what is left without a record is
 * waiting for a paid read, and `pending` is a failed read that will be tried again. A read
 * that has `failed` for good is not counted: nothing more will happen to it, and its own page
 * says so. (Deciding it from the text itself, as extraction does, is too slow for a status
 * the browser polls.)
 */
async function unreadCount(userId: number): Promise<number> {
  const [row] = await sql<{ n: number }[]>`
    SELECT count(*)::int AS n FROM sources s
    JOIN courses c ON c.id = s.course_id AND c.enabled
    WHERE s.user_id = ${userId} AND s.deleted_at IS NULL
      AND s.kind IN ('syllabus', 'assignment', 'announcement', 'discussion', 'page', 'file')
      AND NOT EXISTS (SELECT 1 FROM extraction_runs x WHERE x.revision_id = s.current_revision_id AND x.version = ${EXTRACTOR_VERSION} AND x.status <> 'pending')`;
  return row.n;
}

async function syncStatus(userId: number) {
  const state = syncing.get(userId);
  const [last] = await sql`SELECT id, started_at, finished_at FROM sync_runs WHERE user_id = ${userId} AND finished_at IS NOT NULL ORDER BY id DESC LIMIT 1`;
  return {
    running: Boolean(state),
    course: state?.step ?? null,
    error: syncErrors.get(userId) ?? null,
    unread: state ? 0 : await unreadCount(userId),
    autoExtract: process.env.EASEL_AUTO_EXTRACT === '1',
    last: last ?? null,
  };
}

// SRS 3.2 (Ingest.Download.Query): a change in Canvas shows in Easel within 60 minutes.
// Each user is checked again once SYNC_EVERY_MS has passed since their last check started,
// longest-waiting first, a few at a time. With the default of 45 minutes that leaves 15 for
// waiting in the queue and for the check itself. Record scheduled attempts before starting
// them so a check that fails before creating a sync run still yields its place in line.
if (SYNC_EVERY_MS > 0) {
  let selecting = false;
  setInterval(async () => {
    const free = SYNC_PARALLEL - syncing.size;
    if (selecting || free <= 0) return;
    selecting = true;
    try {
      const due = await sql<{ id: number }[]>`
        WITH due AS (
          SELECT u.id FROM users u
          LEFT JOIN LATERAL (SELECT max(started_at) AS at FROM sync_runs y WHERE y.user_id = u.id) last ON true
          CROSS JOIN LATERAL (SELECT greatest(last.at, u.last_scheduled_sync_attempt_at) AS at) attempt
          WHERE u.canvas_token_enc IS NOT NULL AND u.canvas_error IS NULL
            AND u.id <> ALL(${`{${[...syncing.keys()].join(',')}}`}::integer[])
            AND (attempt.at IS NULL OR attempt.at < now() - make_interval(secs => ${SYNC_EVERY_MS / 1000}))
          ORDER BY attempt.at NULLS FIRST, u.id LIMIT ${free}
        )
        UPDATE users u SET last_scheduled_sync_attempt_at = now()
        FROM due WHERE u.id = due.id
        RETURNING u.id`;
      for (const u of due) startSync(u.id).catch((err) => console.error(`scheduled sync for user ${u.id} could not start:`, err));
    } catch (err) {
      console.error('scheduled sync could not start:', err);
    } finally {
      selecting = false;
    }
  }, Math.min(60_000, SYNC_EVERY_MS)).unref();
}

// ---- Account

const INTRO_SCREENS = ['dates', 'review', 'changes', 'course', 'settings'];

async function me(user: User) {
  const [u] = await sql`
    SELECT canvas_token_enc IS NOT NULL AS canvas_connected, canvas_error, llm_key_enc IS NOT NULL AS has_llm_key, intro_seen,
           (SELECT count(*)::int FROM sessions WHERE user_id = ${user.id}) AS sessions
    FROM users WHERE id = ${user.id}`;
  return { email: user.email, name: user.name, is_admin: user.is_admin, canvas_host: new URL(CANVAS_BASE_URL).host, ...u };
}

/** Store a Canvas token after checking Canvas accepts it. */
async function connectCanvas(user: User, token: unknown) {
  if (typeof token !== 'string' || token.trim().length < 20) throw new HttpError(400, 'Paste the whole access token from Canvas.');
  try {
    await new Canvas(CANVAS_BASE_URL, token.trim()).get('/users/self');
  } catch (err) {
    if (err instanceof CanvasError && err.status === 401) throw new HttpError(400, 'Canvas did not accept that token. Check you copied all of it.');
    throw new HttpError(502, `Could not reach Canvas: ${(err as Error).message}`);
  }
  await sql`UPDATE users SET canvas_base_url = ${CANVAS_BASE_URL}, canvas_token_enc = ${encrypt(token.trim())}, canvas_error = NULL WHERE id = ${user.id}`;
  await startSync(user.id);
}

// ---- Queries. Each takes the user id and filters on it.

async function courses(userId: number) {
  const counts = await sql<{ course_id: number; kind: string; n: number }[]>`
    SELECT course_id, kind, count(*)::int AS n FROM sources WHERE user_id = ${userId} AND deleted_at IS NULL GROUP BY course_id, kind`;
  const rows = await sql<any[]>`SELECT id, code, name, term, enabled FROM courses WHERE user_id = ${userId} ORDER BY enabled DESC, code`;
  return rows.map((c) => ({ ...c, counts: Object.fromEntries(counts.filter((k) => k.course_id === c.id).map((k) => [k.kind, k.n])) }));
}

async function sources(userId: number, courseId: number) {
  const rows = await sql<any[]>`
    SELECT s.id, s.key, s.kind, s.title, s.html_url, s.state, s.deleted_at, s.first_seen_at, r.content, r.blob_sha,
           (SELECT count(*)::int FROM revisions x WHERE x.source_id = s.id) AS revisions,
           -- pending: a read failed and will be tried again. failed: Easel has given up on this version.
           (x.status IN ('pending', 'failed')) AS extraction_pending, (x.status = 'failed') AS extraction_failed
    FROM sources s JOIN revisions r ON r.id = s.current_revision_id
    LEFT JOIN extraction_runs x ON x.revision_id = r.id AND x.version = ${EXTRACTOR_VERSION}
    WHERE s.user_id = ${userId} AND s.course_id = ${courseId}`;
  return rows.map(({ content: c, state, ...s }) => {
    const sub = state?.submission;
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

async function source(userId: number, id: number) {
  const [s] = await sql<any[]>`SELECT s.*, c.code AS course_code FROM sources s JOIN courses c ON c.id = s.course_id WHERE s.id = ${id} AND s.user_id = ${userId}`;
  if (!s) throw notFound();
  const revisions = await sql`SELECT id, sync_id, content, blob_sha, canvas_updated_at, fetched_at FROM revisions WHERE source_id = ${id} ORDER BY id DESC`;
  const [run] = await sql<{ status: string }[]>`SELECT status FROM extraction_runs WHERE revision_id = ${s.current_revision_id} AND version = ${EXTRACTOR_VERSION}`;
  const linksTo = await sql`
    SELECT t.id, t.key, t.kind, t.title, t.deleted_at FROM refs JOIN sources t ON t.key = refs.to_key AND t.user_id = refs.user_id
    WHERE refs.user_id = ${userId} AND refs.from_key = ${s.key} ORDER BY t.title`;
  const linkedFrom = await sql`
    SELECT f.id, f.key, f.kind, f.title, f.deleted_at FROM refs JOIN sources f ON f.key = refs.from_key AND f.user_id = refs.user_id
    WHERE refs.user_id = ${userId} AND refs.to_key = ${s.key} ORDER BY f.title`;
  return { ...s, extraction_pending: run?.status === 'pending' || run?.status === 'failed', extraction_failed: run?.status === 'failed', revisions, linksTo, linkedFrom };
}

/** Everything that happened after a course's first sync: edits, additions, removals. */
function changes(userId: number) {
  return sql`
    WITH base AS (
      SELECT s.course_id, min(r.sync_id) AS first_sync
      FROM revisions r JOIN sources s ON s.id = r.source_id WHERE s.user_id = ${userId} GROUP BY s.course_id)
    SELECT * FROM (
      SELECT CASE WHEN r.id = (SELECT min(id) FROM revisions x WHERE x.source_id = s.id) THEN 'added' ELSE 'changed' END AS type,
             r.fetched_at AS at, s.id, s.kind, s.title, s.course_id, r.id AS revision_id
      FROM revisions r JOIN sources s ON s.id = r.source_id JOIN base b ON b.course_id = s.course_id
      WHERE s.user_id = ${userId} AND r.sync_id > b.first_sync
      UNION ALL
      SELECT 'removed', s.deleted_at, s.id, s.kind, s.title, s.course_id, NULL
      FROM sources s WHERE s.user_id = ${userId} AND s.deleted_at IS NOT NULL) x
    ORDER BY at DESC LIMIT 500`;
}

/** Adds the UTC instant of a timed event, so the browser can show it in its own time zone. */
const withInstant = (e: any) => ({ ...e, starts_at: e.time ? toUtc(e.date, e.time, e.time_zone).toISOString() : null });

async function events(userId: number) {
  // The student's own status comes from the Canvas assignment behind the event, when there is one.
  const evidence = await sql<{ event_id: number; from_canvas: boolean; state: any; edited_at: string | null }[]>`
    SELECT v.event_id, v.from_canvas, s.state,
           -- when the source behind this statement was last edited in Canvas (NULL if it never has been)
           (SELECT r.fetched_at FROM revisions r WHERE r.id = s.current_revision_id
              AND EXISTS (SELECT 1 FROM revisions o WHERE o.source_id = s.id AND o.id < r.id)) AS edited_at
    FROM event_evidence v JOIN sources s ON s.id = v.source_id WHERE s.user_id = ${userId}`;
  const count = new Map<number, number>();
  const submission = new Map<number, unknown>();
  const sourceEdited = new Map<number, string>();
  for (const v of evidence) {
    count.set(v.event_id, (count.get(v.event_id) ?? 0) + 1);
    if (v.edited_at && v.edited_at > (sourceEdited.get(v.event_id) ?? '')) sourceEdited.set(v.event_id, v.edited_at);
    const sub = v.from_canvas ? v.state?.submission : null;
    if (sub) submission.set(v.event_id, { submitted: Boolean(sub.submitted_at), graded: sub.workflow_state === 'graded', late: Boolean(sub.late), missing: Boolean(sub.missing) });
  }
  const rows = await sql<any[]>`SELECT * FROM event_view WHERE user_id = ${userId} AND (NOT gone OR user_status = 'confirmed') ORDER BY date, time`;
  return rows.map((e) => ({ ...withInstant(e), sources: count.get(e.id) ?? 0, submission: submission.get(e.id) ?? null, source_edited_at: sourceEdited.get(e.id) ?? null }));
}

async function event(userId: number, id: number) {
  const [e] = await sql<any[]>`SELECT * FROM event_view WHERE id = ${id} AND user_id = ${userId}`;
  if (!e) throw notFound();
  const evidence = await sql`
    SELECT v.from_canvas, v.title, v.date, v.time, v.confidence, v.quote, v.note, v.changes_earlier_date, v.source_date,
           s.id AS source_id, s.kind AS source_kind, s.title AS source_title
    FROM event_evidence v JOIN sources s ON s.id = v.source_id WHERE v.event_id = ${id} ORDER BY v.from_canvas DESC, v.source_date DESC`;
  const [edited] = await sql<{ at: string | null }[]>`
    SELECT max(r.fetched_at) AS at FROM event_evidence v JOIN sources s ON s.id = v.source_id JOIN revisions r ON r.id = s.current_revision_id
    WHERE v.event_id = ${id} AND EXISTS (SELECT 1 FROM revisions o WHERE o.source_id = s.id AND o.id < r.id)`;
  return { ...withInstant(e), source_edited_at: edited?.at ?? null, evidence };
}


/** The user's decision about an event. Only these fields can be written. */
async function updateEvent(userId: number, id: number, body: any) {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) throw new HttpError(400, 'Send a JSON object');
  const set: Record<string, string | null> = {};
  if ('status' in body) {
    if (![null, 'confirmed', 'rejected'].includes(body.status)) throw new HttpError(400, 'status must be confirmed, rejected or null');
    set.user_status = body.status;
  }
  if ('title' in body) {
    // null: use what the sources say (discard the edit). Anything else must be a real title (SRS Extract.Scan.Validate).
    if (body.title !== null && typeof body.title !== 'string') throw new HttpError(400, 'title must be text');
    if (body.title !== null && !body.title.trim()) throw new HttpError(400, 'Enter a title');
    set.user_title = body.title === null ? null : body.title.trim().slice(0, 200);
  }
  if ('date' in body) {
    if (body.date !== null && !isDate(body.date)) throw new HttpError(400, 'date must be YYYY-MM-DD');
    set.user_date = body.date;
  }
  if ('time' in body) {
    // null: use what the sources say. '': all day. 'HH:MM': that time.
    if (body.time !== null && body.time !== '' && !isTime(body.time)) throw new HttpError(400, 'time must be HH:MM');
    set.user_time = body.time;
  }
  const decided = Object.keys(set).length > 0;
  const updated = await sql`
    UPDATE events SET ${decided ? sql(set) : sql`id = id`}
      ${decided ? sql`, updated_at = now()` : sql``}
      ${body.viewed ? sql`, viewed_at = now()` : sql``}
    WHERE id = ${id} AND user_id = ${userId}`;
  if (!updated.count) throw notFound();
  return event(userId, id);
}

async function sendBlob(res: ServerResponse, userId: number, sha: string) {
  // A file is served only to a user whose own sync downloaded it (SRS SE-3).
  const [row] = await sql<{ content: any }[]>`
    SELECT r.content FROM revisions r JOIN sources s ON s.id = r.source_id WHERE r.blob_sha = ${sha} AND s.user_id = ${userId} LIMIT 1`;
  if (!row || !hasBlob(sha)) throw new HttpError(404, 'File not stored');
  const c = row.content;
  // Only types a browser can show safely are served inline; everything else downloads.
  const inline = /^(application\/pdf|image\/(png|jpeg|gif|webp)|text\/plain)$/.test(c.content_type ?? '');
  res.writeHead(200, {
    'content-type': inline ? c.content_type : 'application/octet-stream',
    'content-length': statSync(blobPath(sha)).size,
    'content-disposition': `${inline ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(c.name ?? sha)}`,
    'x-content-type-options': 'nosniff',
    'cache-control': 'private',
  });
  createReadStream(blobPath(sha)).pipe(res);
}

/** For the Administrator user class: who is using Easel and what it has cost. No course content. */
async function adminOverview() {
  const users = await sql`
    SELECT u.email, u.created_at, u.last_login_at, u.canvas_token_enc IS NOT NULL AS canvas_connected, u.canvas_error,
           u.llm_key_enc IS NOT NULL AS own_llm_key,
           (SELECT count(*)::int FROM sources s WHERE s.user_id = u.id) AS sources,
           (SELECT count(*)::int FROM events e WHERE e.user_id = u.id AND NOT e.gone) AS events,
           (SELECT count(*)::int FROM extraction_runs x JOIN revisions r ON r.id = x.revision_id JOIN sources s ON s.id = r.source_id
             WHERE s.user_id = u.id AND r.id = s.current_revision_id AND x.status IN ('pending', 'failed')) AS extraction_failures,
           (SELECT coalesce(sum(c.input_tokens), 0)::int FROM extraction_cache c WHERE c.user_id = u.id) AS input_tokens,
           (SELECT coalesce(sum(c.output_tokens), 0)::int FROM extraction_cache c WHERE c.user_id = u.id) AS output_tokens,
           (SELECT max(finished_at) FROM sync_runs y WHERE y.user_id = u.id) AS last_sync
    FROM users u ORDER BY u.created_at`;
  // Token counts exist only for answers produced since they started being recorded.
  const [cache] = await sql`
    SELECT count(*)::int AS model_calls,
           coalesce(sum(input_tokens) FILTER (WHERE NOT own_key), 0)::int AS host_input_tokens,
           coalesce(sum(output_tokens) FILTER (WHERE NOT own_key), 0)::int AS host_output_tokens
    FROM extraction_cache`;
  // The daily limit on the host's key (EASEL_HOST_DAILY_TOKENS; null when there is none) and today's use of it, in tokens.
  return { users, ...cache, host_daily_limit: HOST_DAILY_TOKENS || null, host_tokens_today: await hostTokensToday(sql) };
}

const MIME: Record<string, string> = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.woff2': 'font/woff2' };
function sendStatic(res: ServerResponse, path: string) {
  let file = normalize(join(DIST, path));
  if (!file.startsWith(DIST) || !existsSync(file) || statSync(file).isDirectory()) file = join(DIST, 'index.html');
  if (!existsSync(file)) return json(res, { error: 'UI not built. Run `npm run dev`, or `npm run build` first.' }, 404);
  res.writeHead(200, { 'content-type': MIME[extname(file)] ?? 'application/octet-stream' });
  createReadStream(file).pipe(res);
}

// ---- Routing

/**
 * Is this POST coming from a page on another site? Browsers say so directly in
 * Sec-Fetch-Site, which survives a proxy (the Vite dev server, a load balancer)
 * that rewrites Host. Older browsers only send Origin, compared against our own addresses.
 */
function isCrossSite(req: IncomingMessage): boolean {
  const site = req.headers['sec-fetch-site'];
  if (typeof site === 'string') return site !== 'same-origin' && site !== 'none';
  const origin = req.headers.origin;
  if (!origin) return false; // not a browser (curl, tests)
  const host = new URL(origin).host;
  return host !== req.headers.host && host !== req.headers['x-forwarded-host'] && host !== new URL(config().appUrl).host;
}

async function route(req: IncomingMessage, res: ServerResponse) {
  const url = new URL(req.url ?? '/', 'http://localhost');
  const p = url.pathname;
  const method = req.method ?? 'GET';
  const post = method === 'POST';
  let m: RegExpExecArray | null;

  if (post && isCrossSite(req)) throw new HttpError(403, 'Cross-site request refused');

  // -- Open to everyone
  if (p === '/auth/config') {
    const c = config();
    return json(res, { google: Boolean(c.googleId && c.googleSecret), dev: c.devLogin, domain: c.domain });
  }
  if (p === '/auth/google') return googleRedirect(res);
  if (p === '/auth/google/callback') {
    try {
      await startSession(sql, res, await googleCallback(sql, req, res, url.searchParams), req);
      res.writeHead(302, { location: '/' });
    } catch (err) {
      if (!(err instanceof AuthError)) throw err;
      res.writeHead(302, { location: `/#/signin/${encodeURIComponent(err.message)}` });
    }
    return res.end();
  }
  if (p === '/auth/dev' && post) {
    await startSession(sql, res, await devLogin(sql, (await readJson(req)).email), req);
    return json(res, { ok: true });
  }
  if ((m = /^\/feed\/([A-Za-z0-9_-]+)\.ics$/.exec(p))) {
    // The token in the URL is the credential; calendar apps cannot sign in.
    const userId = await userForFeedToken(sql, m[1]);
    if (!userId) throw new HttpError(404, 'This calendar link is no longer valid');
    res.writeHead(200, { 'content-type': 'text/calendar; charset=utf-8', 'cache-control': 'no-cache' });
    return res.end(await buildFeed(sql, userId, config().appUrl));
  }
  if (!p.startsWith('/api/') && !p.startsWith('/auth/')) return sendStatic(res, p);

  // -- Everything below needs a signed-in user
  const user = await currentUser(sql, req);
  if (!user) throw new HttpError(401, 'Sign in to continue');
  const uid = user.id;

  if (post) {
    if (p === '/auth/logout' || p === '/auth/logout-all') {
      await endSession(sql, req, res, p.endsWith('-all'), uid);
      return json(res, { ok: true });
    }
    if (p === '/api/account/delete') {
      await deleteAccount(sql, uid);
      await endSession(sql, req, res, false, uid);
      return json(res, { ok: true });
    }
    if (p === '/api/canvas') {
      await connectCanvas(user, (await readJson(req)).token);
      return json(res, await me(user));
    }
    if (p === '/api/canvas/remove') {
      await sql`UPDATE users SET canvas_token_enc = NULL, canvas_error = NULL WHERE id = ${uid}`;
      return json(res, await me(user));
    }
    if (p === '/api/llm-key') {
      const key = (await readJson(req)).key;
      if (typeof key !== 'string' || key.trim().length < 20) throw new HttpError(400, 'Paste the whole API key.');
      await sql`UPDATE users SET llm_key_enc = ${encrypt(key.trim())} WHERE id = ${uid}`;
      return json(res, await me(user));
    }
    if (p === '/api/llm-key/remove') {
      await sql`UPDATE users SET llm_key_enc = NULL WHERE id = ${uid}`;
      return json(res, await me(user));
    }
    if (p === '/api/intro') {
      // The walkthrough for one screen (or all of them) has been finished or skipped.
      const screen = (await readJson(req)).screen;
      const seen = screen === 'all' ? [...INTRO_SCREENS] : INTRO_SCREENS.includes(screen) ? [screen] : null;
      if (!seen) throw new HttpError(400, `screen must be one of ${INTRO_SCREENS.join(', ')} or all`);
      await sql`UPDATE users SET intro_seen = ARRAY(SELECT DISTINCT unnest(intro_seen || ${seen}::text[])) WHERE id = ${uid}`;
      return json(res, await me(user));
    }
    if (p === '/api/sync') {
      await startSync(uid);
      return json(res, await syncStatus(uid));
    }
    if (p === '/api/feed/rotate') return json(res, { url: `${config().appUrl}/feed/${await feedToken(sql, uid, true)}.ics` });
    if ((m = /^\/api\/events\/(\d+)$/.exec(p))) return json(res, await updateEvent(uid, Number(m[1]), await readJson(req)));
    if ((m = /^\/api\/courses\/(\d+)$/.exec(p))) {
      const enabled = Boolean((await readJson(req)).enabled);
      const done = await sql`UPDATE courses SET enabled = ${enabled} WHERE id = ${Number(m[1])} AND user_id = ${uid}`;
      if (!done.count) throw notFound();
      return json(res, await courses(uid));
    }
    throw notFound();
  }
  if (method !== 'GET') throw new HttpError(405, 'Method not allowed');

  if (p === '/api/me') return json(res, await me(user));
  if (p === '/api/sync') return json(res, await syncStatus(uid));
  if (p === '/api/courses') return json(res, await courses(uid));
  if (p === '/api/changes') return json(res, await changes(uid));
  if (p === '/api/events') return json(res, await events(uid));
  if (p === '/api/feed') return json(res, { url: `${config().appUrl}/feed/${await feedToken(sql, uid)}.ics` });
  if (p === '/api/admin') {
    if (!user.is_admin) throw new HttpError(403, 'Administrators only');
    return json(res, await adminOverview());
  }
  if ((m = /^\/api\/courses\/(\d+)\/sources$/.exec(p))) return json(res, await sources(uid, Number(m[1])));
  if ((m = /^\/api\/sources\/(\d+)$/.exec(p))) return json(res, await source(uid, Number(m[1])));
  if ((m = /^\/api\/events\/(\d+)$/.exec(p))) return json(res, await event(uid, Number(m[1])));
  if ((m = /^\/api\/blobs\/([0-9a-f]{64})$/.exec(p))) return sendBlob(res, uid, m[1]);
  throw notFound();
}

createServer((req, res) => {
  route(req, res).catch((err) => {
    if (res.headersSent) return res.end();
    if (err instanceof HttpError || err instanceof AuthError) return json(res, { error: err.message }, err instanceof HttpError ? err.status : 400);
    console.error(err);
    json(res, { error: 'Something went wrong on the server' }, 500);
  });
}).listen(PORT, HOST, () => console.log(`Easel on http://${HOST === '0.0.0.0' ? 'localhost' : HOST}:${PORT}`));

// Exit cleanly when asked to stop (docker stop, Ctrl-C, the test suite), so buffered output and
// coverage data are written instead of being lost to the default signal death.
for (const signal of ['SIGTERM', 'SIGINT'] as const) process.on(signal, () => process.exit(0));
