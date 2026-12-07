// Pulls everything readable from the user's Canvas courses into SQLite,
// writing a new revision only when a source's content actually changed.

import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { Canvas, CanvasError } from './canvas.ts';
import { BLOB_DIR } from './db.ts';

export type Kind =
  | 'syllabus'
  | 'assignment'
  | 'announcement'
  | 'discussion'
  | 'module'
  | 'calendar_event'
  | 'page'
  | 'file';

type Item = {
  kind: Kind;
  canvasId: string | number;
  title: string;
  htmlUrl?: string | null;
  updatedAt?: string | null;
  /** Meaningful content. Hashed; a change here creates a revision. */
  content: Record<string, unknown>;
  /** Volatile per-user state. Stored, never versioned. */
  state?: Record<string, unknown>;
  blobSha?: string | null;
  /** HTML bodies to scan for links to files and pages. */
  html?: (string | null | undefined)[];
};

type Outcome = 'new' | 'changed' | 'unchanged';
type KindStats = { new: number; changed: number; unchanged: number; deleted: number };
export type CourseStats = {
  course: string;
  kinds: Partial<Record<Kind, KindStats>>;
  unavailable: string[];
  errors: string[];
};

const MAX_FILE_BYTES = 100 * 1024 * 1024;
const SKIP_DOWNLOAD = /^(video|audio)\//;

const sha256 = (data: string | Buffer) => createHash('sha256').update(data).digest('hex');
const now = () => new Date().toISOString();

/** Canvas rewrites file links with per-request verifier tokens; drop them so hashes are stable. */
const cleanHtml = (html: string | null | undefined) =>
  (html ?? '').replace(/([?&]|&amp;)verifier=[A-Za-z0-9]+/g, '').trim();

export function blobPath(sha: string) {
  return join(BLOB_DIR, sha.slice(0, 2), sha);
}

export async function sync(db: DatabaseSync, canvas: Canvas, log = console.log) {
  const syncId = Number(
    db.prepare('INSERT INTO sync_runs (started_at) VALUES (?)').run(now()).lastInsertRowid,
  );

  const courses = await canvas.list(
    '/courses?enrollment_state=active&include[]=term&include[]=syllabus_body',
  );
  const upsertCourse = db.prepare(`
    INSERT INTO courses (id, code, name, term, enabled, raw, first_seen_at, last_seen_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET code=excluded.code, name=excluded.name, term=excluded.term,
      raw=excluded.raw, last_seen_at=excluded.last_seen_at`);
  for (const c of courses) {
    // Default: follow courses in a dated term that hasn't ended. Clubs and
    // departments live in an undated "Organizations" term. Flip `enabled` to override.
    const end = c.term?.end_at ? Date.parse(c.term.end_at) : NaN;
    const enabled = end > Date.now() ? 1 : 0;
    const { syllabus_body, ...raw } = c;
    upsertCourse.run(c.id, c.course_code, c.name, c.term?.name ?? null, enabled, JSON.stringify(raw), now(), now());
  }

  const enabled = new Set(
    db.prepare('SELECT id FROM courses WHERE enabled = 1').all().map((r) => r.id as number),
  );
  const all: CourseStats[] = [];
  for (const c of courses) {
    if (!enabled.has(c.id)) {
      log(`- skipping ${c.course_code} (not enabled)`);
      continue;
    }
    log(`- ${c.course_code}`);
    all.push(await syncCourse(db, canvas, syncId, c));
  }

  db.prepare('UPDATE sync_runs SET finished_at = ?, stats = ? WHERE id = ?').run(
    now(),
    JSON.stringify({ requests: canvas.requests, courses: all }),
    syncId,
  );
  return { syncId, courses: all, requests: canvas.requests };
}

async function syncCourse(db: DatabaseSync, canvas: Canvas, syncId: number, course: any): Promise<CourseStats> {
  const cid: number = course.id;
  const stats: CourseStats = { course: course.course_code, kinds: {}, unavailable: [], errors: [] };
  const bump = (kind: Kind, field: keyof KindStats) => {
    const k = (stats.kinds[kind] ??= { new: 0, changed: 0, unchanged: 0, deleted: 0 });
    k[field]++;
  };

  // Files and pages are often not listable (tab disabled), so we collect ids
  // from everywhere they are referenced and fetch them one by one.
  const fileIds = new Set<number>();
  const fileObjs = new Map<number, any>();
  const pageRefs = new Set<string>(); // url slugs

  const q = {
    source: db.prepare('SELECT s.*, r.hash, r.blob_sha FROM sources s LEFT JOIN revisions r ON r.id = s.current_revision_id WHERE s.key = ?'),
    insertSource: db.prepare(`INSERT INTO sources (key, course_id, kind, canvas_id, title, html_url, state, first_seen_at, last_seen_at, last_seen_sync)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`),
    touchSource: db.prepare('UPDATE sources SET title=?, html_url=?, state=?, last_seen_at=?, last_seen_sync=?, deleted_at=NULL WHERE id=?'),
    insertRev: db.prepare('INSERT INTO revisions (source_id, sync_id, hash, content, blob_sha, canvas_updated_at, fetched_at) VALUES (?, ?, ?, ?, ?, ?, ?)'),
    setRev: db.prepare('UPDATE sources SET current_revision_id=? WHERE id=?'),
    clearRefs: db.prepare('DELETE FROM refs WHERE from_key = ?'),
    addRef: db.prepare('INSERT OR IGNORE INTO refs (from_key, to_key) VALUES (?, ?)'),
    markDeleted: db.prepare('UPDATE sources SET deleted_at=? WHERE key=? AND deleted_at IS NULL'),
    sweep: db.prepare('UPDATE sources SET deleted_at=? WHERE course_id=? AND kind=? AND last_seen_sync<>? AND deleted_at IS NULL'),
    known: db.prepare('SELECT canvas_id, state FROM sources WHERE course_id=? AND kind=? AND deleted_at IS NULL'),
  };

  function save(item: Item): Outcome {
    const key = `${item.kind}:${item.canvasId}`;
    const content = JSON.stringify(item.content);
    const hash = sha256(content);
    const state = item.state ? JSON.stringify(item.state) : null;
    const t = now();

    const existing = q.source.get(key) as any;
    let sourceId: number;
    let outcome: Outcome;
    if (!existing) {
      sourceId = Number(
        q.insertSource.run(key, cid, item.kind, String(item.canvasId), item.title, item.htmlUrl ?? null, state, t, t, syncId).lastInsertRowid,
      );
      outcome = 'new';
    } else {
      sourceId = existing.id;
      q.touchSource.run(item.title, item.htmlUrl ?? null, state, t, syncId, sourceId);
      outcome = existing.hash === hash ? 'unchanged' : 'changed';
    }
    if (outcome !== 'unchanged') {
      const rev = q.insertRev.run(sourceId, syncId, hash, content, item.blobSha ?? null, item.updatedAt ?? null, t);
      q.setRev.run(Number(rev.lastInsertRowid), sourceId);
    }

    // Links out of this source's HTML.
    q.clearRefs.run(key);
    for (const html of item.html ?? []) {
      if (!html) continue;
      for (const m of html.matchAll(/\/files\/(\d+)/g)) {
        fileIds.add(Number(m[1]));
        q.addRef.run(key, `file:${m[1]}`);
      }
      for (const m of html.matchAll(new RegExp(`/courses/${cid}/pages/([^"'?#/\\s<]+)`, 'g'))) {
        pageRefs.add(decodeURIComponent(m[1]));
      }
    }
    bump(item.kind, outcome);
    return outcome;
  }

  /** Run one listing. Returns true if it completed, so missing items can be treated as deleted. */
  async function section(kind: Kind, fn: () => Promise<void>) {
    try {
      await fn();
      const swept = q.sweep.run(now(), cid, kind, syncId).changes;
      for (let i = 0; i < Number(swept); i++) bump(kind, 'deleted');
    } catch (err) {
      if (err instanceof CanvasError && [401, 403, 404].includes(err.status)) {
        stats.unavailable.push(`${kind}: ${err.message}`);
      } else {
        stats.errors.push(`${kind}: ${(err as Error).message}`);
      }
    }
  }

  await section('syllabus', async () => {
    const body = cleanHtml(course.syllabus_body);
    if (!body) return;
    save({
      kind: 'syllabus',
      canvasId: cid,
      title: `${course.course_code} syllabus`,
      htmlUrl: `${canvas.base}/courses/${cid}/assignments/syllabus`,
      content: { body },
      html: [body],
    });
  });

  await section('assignment', async () => {
    for (const a of await canvas.list(`/courses/${cid}/assignments?include[]=submission`)) {
      const description = cleanHtml(a.description);
      const s = a.submission;
      save({
        kind: 'assignment',
        canvasId: a.id,
        title: a.name,
        htmlUrl: a.html_url,
        updatedAt: a.updated_at,
        content: {
          name: a.name,
          description,
          due_at: a.due_at,
          unlock_at: a.unlock_at,
          lock_at: a.lock_at,
          points_possible: a.points_possible,
          submission_types: a.submission_types,
          is_quiz: Boolean(a.is_quiz_assignment || a.quiz_id),
        },
        state: {
          locked_for_user: a.locked_for_user,
          submission: s && {
            workflow_state: s.workflow_state,
            submitted_at: s.submitted_at,
            graded_at: s.graded_at,
            score: s.score,
            grade: s.grade,
            late: s.late,
            missing: s.missing,
            excused: s.excused,
          },
        },
        html: [description],
      });
    }
  });

  const topic = (kind: 'announcement' | 'discussion') => async () => {
    const only = kind === 'announcement' ? '?only_announcements=true' : '';
    for (const d of await canvas.list(`/courses/${cid}/discussion_topics${only}`)) {
      const message = cleanHtml(d.message);
      for (const f of d.attachments ?? []) {
        fileIds.add(f.id);
        fileObjs.set(f.id, f);
      }
      const key = `${kind}:${d.id}`;
      save({
        kind,
        canvasId: d.id,
        title: d.title,
        htmlUrl: d.html_url,
        updatedAt: d.last_reply_at ?? d.posted_at,
        content: {
          title: d.title,
          message,
          posted_at: d.posted_at ?? d.delayed_post_at,
          author: d.author?.display_name ?? d.user_name ?? null,
          attachments: (d.attachments ?? []).map((f: any) => ({ id: f.id, name: f.display_name })),
        },
        state: { read_state: d.read_state, locked_for_user: d.locked_for_user },
        html: [message],
      });
      for (const f of d.attachments ?? []) q.addRef.run(key, `file:${f.id}`);
    }
  };
  await section('announcement', topic('announcement'));
  await section('discussion', topic('discussion'));

  await section('module', async () => {
    for (const m of await canvas.list(`/courses/${cid}/modules?include[]=items`)) {
      // Canvas omits `items` when a module is large.
      const items: any[] = m.items ?? (await canvas.list(`/courses/${cid}/modules/${m.id}/items`));
      const key = `module:${m.id}`;
      save({
        kind: 'module',
        canvasId: m.id,
        title: m.name,
        htmlUrl: `${canvas.base}/courses/${cid}/modules#module_${m.id}`,
        content: {
          name: m.name,
          position: m.position,
          unlock_at: m.unlock_at,
          items: items.map((i) => ({
            title: i.title,
            type: i.type,
            content_id: i.content_id ?? null,
            page_url: i.page_url ?? null,
            external_url: i.external_url ?? null,
            indent: i.indent,
          })),
        },
      });
      for (const i of items) {
        if (i.type === 'File' && i.content_id) {
          fileIds.add(i.content_id);
          q.addRef.run(key, `file:${i.content_id}`);
        } else if (i.type === 'Page' && i.page_url) {
          pageRefs.add(i.page_url);
        } else if (i.type === 'Assignment' && i.content_id) {
          q.addRef.run(key, `assignment:${i.content_id}`);
        }
      }
    }
  });

  await section('calendar_event', async () => {
    for (const e of await canvas.list(`/calendar_events?all_events=true&context_codes[]=course_${cid}`)) {
      const description = cleanHtml(e.description);
      save({
        kind: 'calendar_event',
        canvasId: e.id,
        title: e.title,
        htmlUrl: e.html_url,
        updatedAt: e.updated_at,
        content: {
          title: e.title,
          description,
          start_at: e.start_at,
          end_at: e.end_at,
          all_day: e.all_day,
          location: e.location_name ?? null,
        },
        html: [description],
      });
    }
  });

  // ---- Pages: listing is usually disabled, so walk references to a fixpoint.
  {
    try {
      const front = await canvas.get(`/courses/${cid}/front_page`);
      pageRefs.add(front.url);
    } catch {}
    try {
      for (const p of await canvas.list(`/courses/${cid}/pages`)) pageRefs.add(p.url);
    } catch {}
    const seenIds = new Set<string>();
    const done = new Set<string>();
    const fetchPage = async (ref: string, knownId?: string) => {
      try {
        const p = await canvas.get(`/courses/${cid}/pages/${encodeURIComponent(ref)}`);
        const body = cleanHtml(p.body);
        seenIds.add(String(p.page_id));
        done.add(p.url);
        save({
          kind: 'page',
          canvasId: p.page_id,
          title: p.title,
          htmlUrl: p.html_url,
          updatedAt: p.updated_at,
          content: { title: p.title, body },
          state: { url: p.url, front_page: p.front_page, locked_for_user: p.locked_for_user },
          html: [body],
        });
      } catch (err) {
        if (err instanceof CanvasError && err.status === 404) {
          if (knownId && q.markDeleted.run(now(), `page:${knownId}`).changes) bump('page', 'deleted');
        } else if (!(err instanceof CanvasError && [401, 403].includes(err.status))) {
          stats.errors.push(`page ${ref}: ${(err as Error).message}`);
        }
      }
    };
    for (let round = 0; round < 5; round++) {
      const todo = [...pageRefs].filter((r) => !done.has(r));
      if (!todo.length) break;
      for (const ref of todo) {
        done.add(ref);
        await fetchPage(ref);
      }
    }
    // Pages we knew about that nothing links to any more: check them directly.
    for (const row of q.known.all(cid, 'page') as any[]) {
      if (!seenIds.has(row.canvas_id)) await fetchPage(`page_id:${row.canvas_id}`, row.canvas_id);
    }
  }

  // ---- Files
  {
    try {
      for (const f of await canvas.list(`/courses/${cid}/files`)) {
        fileIds.add(f.id);
        fileObjs.set(f.id, f);
      }
    } catch (err) {
      if (err instanceof CanvasError) stats.unavailable.push(`file listing: ${err.message}`);
      else stats.errors.push(`file listing: ${(err as Error).message}`);
    }
    for (const row of q.known.all(cid, 'file') as any[]) fileIds.add(Number(row.canvas_id));

    for (const id of fileIds) {
      let f = fileObjs.get(id);
      try {
        if (!f) {
          try {
            f = await canvas.get(`/courses/${cid}/files/${id}`);
          } catch (err) {
            if (!(err instanceof CanvasError)) throw err;
            f = await canvas.get(`/files/${id}`); // linked from another course
          }
        }
      } catch (err) {
        const key = `file:${id}`;
        if (err instanceof CanvasError && err.status === 404) {
          if (q.markDeleted.run(now(), key).changes) bump('file', 'deleted');
        } else if (err instanceof CanvasError) {
          stats.unavailable.push(`file ${id}: ${err.message}`);
        } else {
          stats.errors.push(`file ${id}: ${(err as Error).message}`);
        }
        continue;
      }

      const contentType: string = f['content-type'] ?? f.content_type ?? 'unknown';
      const prev = q.source.get(`file:${id}`) as any;
      const prevState = prev?.state ? JSON.parse(prev.state) : null;
      let sha: string | null = null;
      let skipped: string | null = null;

      if (prev?.blob_sha && prevState?.updated_at === f.updated_at && prevState?.size === f.size && existsSync(blobPath(prev.blob_sha))) {
        sha = prev.blob_sha; // unchanged on Canvas; don't re-download
      } else if (!f.url) {
        skipped = 'locked';
      } else if (SKIP_DOWNLOAD.test(contentType)) {
        skipped = 'media';
      } else if (f.size > MAX_FILE_BYTES) {
        skipped = 'too large';
      } else {
        try {
          const bytes = await canvas.download(f.url);
          sha = sha256(bytes);
          const path = blobPath(sha);
          if (!existsSync(path)) {
            mkdirSync(dirname(path), { recursive: true });
            writeFileSync(path, bytes);
          }
        } catch (err) {
          skipped = `download failed: ${(err as Error).message}`;
          stats.errors.push(`file ${id} (${f.display_name}): ${skipped}`);
        }
      }

      save({
        kind: 'file',
        canvasId: id,
        title: f.display_name,
        htmlUrl: `${canvas.base}/courses/${cid}/files/${id}`,
        updatedAt: f.updated_at,
        content: {
          name: f.display_name,
          content_type: contentType,
          size: f.size,
          sha256: sha,
          // Without bytes, fall back to Canvas's own modification time to detect change.
          ...(sha ? {} : { modified_at: f.modified_at ?? f.updated_at }),
        },
        state: { updated_at: f.updated_at, size: f.size, folder_id: f.folder_id, skipped },
        blobSha: sha,
      });
    }
  }

  return stats;
}
