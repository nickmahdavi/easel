// Stage 1: pull everything readable from one user's Canvas courses into the
// store, writing a new revision only when a source's content actually changed.

import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { Canvas, CanvasError } from './canvas.ts';
import { BLOB_DIR, type Sql } from './db.ts';
import { sha256 } from './secrets.ts';

export type Kind = 'syllabus' | 'assignment' | 'announcement' | 'discussion' | 'module' | 'calendar_event' | 'page' | 'file';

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

type KindStats = { new: number; changed: number; unchanged: number; deleted: number };
export type CourseStats = { course: string; kinds: Partial<Record<Kind, KindStats>>; unavailable: string[]; errors: string[] };

const MAX_FILE_BYTES = 100 * 1024 * 1024;
const SKIP_DOWNLOAD = /^(video|audio)\//;

/** Canvas rewrites file links with per-request verifier tokens; drop them so hashes are stable. */
const cleanHtml = (html: string | null | undefined) => (html ?? '').replace(/([?&]|&amp;)verifier=[A-Za-z0-9]+/g, '').trim();

export function blobPath(sha: string) {
  return join(BLOB_DIR, sha.slice(0, 2), sha);
}

export async function sync(sql: Sql, userId: number, canvas: Canvas, log: (line: string) => void = console.log) {
  const [{ id: syncId }] = await sql<{ id: number }[]>`INSERT INTO sync_runs (user_id) VALUES (${userId}) RETURNING id`;

  const courses = await canvas.list('/courses?enrollment_state=active&include[]=term&include[]=syllabus_body');
  const all: CourseStats[] = [];
  for (const c of courses) {
    // Default: follow courses in a dated term that hasn't ended. Clubs and
    // departments live in an undated "Organizations" term. `enabled` can be flipped per course.
    const end = c.term?.end_at ? Date.parse(c.term.end_at) : NaN;
    const { syllabus_body, ...raw } = c;
    const [course] = await sql<{ id: number; enabled: boolean }[]>`
      INSERT INTO courses (user_id, canvas_id, code, name, term, time_zone, enabled, raw)
      VALUES (${userId}, ${c.id}, ${c.course_code}, ${c.name}, ${c.term?.name ?? null}, ${c.time_zone ?? 'America/New_York'}, ${end > Date.now()}, ${sql.json(raw)})
      ON CONFLICT (user_id, canvas_id) DO UPDATE SET code = excluded.code, name = excluded.name, term = excluded.term,
        time_zone = excluded.time_zone, raw = excluded.raw, last_seen_at = now()
      RETURNING id, enabled`;
    if (!course.enabled) {
      log(`- skipping ${c.course_code} (not enabled)`);
      continue;
    }
    log(`- ${c.course_code}`);
    all.push(await syncCourse(sql, userId, canvas, syncId, course.id, c));
  }

  await sql`UPDATE sync_runs SET finished_at = now(), stats = ${sql.json({ requests: canvas.requests, courses: all } as any)} WHERE id = ${syncId}`;
  return { syncId, courses: all, requests: canvas.requests };
}

async function syncCourse(sql: Sql, userId: number, canvas: Canvas, syncId: number, courseId: number, course: any): Promise<CourseStats> {
  const cid: number = course.id; // Canvas's id, for API paths; `courseId` is ours
  const stats: CourseStats = { course: course.course_code, kinds: {}, unavailable: [], errors: [] };
  const bump = (kind: Kind, field: keyof KindStats, n = 1) => {
    const k = (stats.kinds[kind] ??= { new: 0, changed: 0, unchanged: 0, deleted: 0 });
    k[field] += n;
  };

  // Files and pages are often not listable (tab disabled), so we collect ids
  // from everywhere they are referenced and fetch them one by one.
  const fileIds = new Set<number>();
  const fileObjs = new Map<number, any>();
  const pageRefs = new Set<string>(); // url slugs
  const pageLinks: [from: string, slug: string][] = []; // who links to which page; resolved to ids once pages are fetched
  const pageIdBySlug = new Map<string, string>();

  const lookup = async (key: string) =>
    (
      await sql<{ id: number; state: any; hash: string | null; blob_sha: string | null }[]>`
        SELECT s.id, s.state, r.hash, r.blob_sha FROM sources s LEFT JOIN revisions r ON r.id = s.current_revision_id
        WHERE s.user_id = ${userId} AND s.key = ${key}`
    )[0];
  const addRef = (from: string, to: string) => sql`INSERT INTO refs (user_id, from_key, to_key) VALUES (${userId}, ${from}, ${to}) ON CONFLICT DO NOTHING`;
  const markDeleted = async (key: string) => (await sql`UPDATE sources SET deleted_at = now() WHERE user_id = ${userId} AND key = ${key} AND deleted_at IS NULL`).count;
  const known = (kind: Kind) => sql<{ canvas_id: string }[]>`SELECT canvas_id FROM sources WHERE course_id = ${courseId} AND kind = ${kind} AND deleted_at IS NULL`;

  async function save(item: Item) {
    const key = `${item.kind}:${item.canvasId}`;
    const hash = sha256(JSON.stringify(item.content));
    const state = item.state ? sql.json(item.state as any) : null;

    const existing = await lookup(key);
    let sourceId: number;
    let outcome: 'new' | 'changed' | 'unchanged';
    if (!existing) {
      [{ id: sourceId }] = await sql<{ id: number }[]>`
        INSERT INTO sources (user_id, course_id, key, kind, canvas_id, title, html_url, state, last_seen_sync)
        VALUES (${userId}, ${courseId}, ${key}, ${item.kind}, ${String(item.canvasId)}, ${item.title}, ${item.htmlUrl ?? null}, ${state}, ${syncId})
        RETURNING id`;
      outcome = 'new';
    } else {
      sourceId = existing.id;
      await sql`UPDATE sources SET title = ${item.title}, html_url = ${item.htmlUrl ?? null}, state = ${state}, last_seen_at = now(), last_seen_sync = ${syncId}, deleted_at = NULL WHERE id = ${sourceId}`;
      outcome = existing.hash === hash ? 'unchanged' : 'changed';
    }
    if (outcome !== 'unchanged') {
      const [rev] = await sql<{ id: number }[]>`
        INSERT INTO revisions (source_id, sync_id, hash, content, blob_sha, canvas_updated_at)
        VALUES (${sourceId}, ${syncId}, ${hash}, ${sql.json(item.content as any)}, ${item.blobSha ?? null}, ${item.updatedAt ?? null})
        RETURNING id`;
      await sql`UPDATE sources SET current_revision_id = ${rev.id} WHERE id = ${sourceId}`;
    }

    // Links out of this source's HTML.
    await sql`DELETE FROM refs WHERE user_id = ${userId} AND from_key = ${key}`;
    for (const html of item.html ?? []) {
      if (!html) continue;
      for (const m of html.matchAll(/\/files\/(\d+)/g)) {
        fileIds.add(Number(m[1]));
        await addRef(key, `file:${m[1]}`);
      }
      for (const m of html.matchAll(new RegExp(`/courses/${cid}/pages/([^"'?#/\\s<]+)`, 'g'))) {
        pageRefs.add(decodeURIComponent(m[1]));
        pageLinks.push([key, decodeURIComponent(m[1])]);
      }
    }
    bump(item.kind, outcome);
  }

  /** Run one listing. If it completes, anything of that kind not seen this sync is treated as deleted. */
  async function section(kind: Kind, fn: () => Promise<void>) {
    try {
      await fn();
      const swept = await sql`UPDATE sources SET deleted_at = now() WHERE course_id = ${courseId} AND kind = ${kind} AND last_seen_sync <> ${syncId} AND deleted_at IS NULL`;
      if (swept.count) bump(kind, 'deleted', swept.count);
    } catch (err) {
      if (err instanceof CanvasError && [401, 403, 404].includes(err.status)) stats.unavailable.push(`${kind}: ${err.message}`);
      else stats.errors.push(`${kind}: ${(err as Error).message}`);
    }
  }

  await section('syllabus', async () => {
    const body = cleanHtml(course.syllabus_body);
    if (!body) return;
    await save({ kind: 'syllabus', canvasId: cid, title: `${course.course_code} syllabus`, htmlUrl: `${canvas.base}/courses/${cid}/assignments/syllabus`, content: { body }, html: [body] });
  });

  await section('assignment', async () => {
    for (const a of await canvas.list(`/courses/${cid}/assignments?include[]=submission`)) {
      const description = cleanHtml(a.description);
      const s = a.submission;
      await save({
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
      await save({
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
      for (const f of d.attachments ?? []) await addRef(`${kind}:${d.id}`, `file:${f.id}`);
    }
  };
  await section('announcement', topic('announcement'));
  await section('discussion', topic('discussion'));

  await section('module', async () => {
    for (const m of await canvas.list(`/courses/${cid}/modules?include[]=items`)) {
      // Canvas omits `items` when a module is large.
      const items: any[] = m.items ?? (await canvas.list(`/courses/${cid}/modules/${m.id}/items`));
      const key = `module:${m.id}`;
      await save({
        kind: 'module',
        canvasId: m.id,
        title: m.name,
        htmlUrl: `${canvas.base}/courses/${cid}/modules#module_${m.id}`,
        content: {
          name: m.name,
          position: m.position,
          unlock_at: m.unlock_at,
          items: items.map((i) => ({ title: i.title, type: i.type, content_id: i.content_id ?? null, page_url: i.page_url ?? null, external_url: i.external_url ?? null, indent: i.indent })),
        },
      });
      for (const i of items) {
        if (i.type === 'File' && i.content_id) {
          fileIds.add(i.content_id);
          await addRef(key, `file:${i.content_id}`);
        } else if (i.type === 'Page' && i.page_url) {
          pageRefs.add(i.page_url);
          pageLinks.push([key, i.page_url]);
        } else if (i.type === 'Assignment' && i.content_id) {
          await addRef(key, `assignment:${i.content_id}`);
        }
      }
    }
  });

  await section('calendar_event', async () => {
    for (const e of await canvas.list(`/calendar_events?all_events=true&context_codes[]=course_${cid}`)) {
      const description = cleanHtml(e.description);
      await save({
        kind: 'calendar_event',
        canvasId: e.id,
        title: e.title,
        htmlUrl: e.html_url,
        updatedAt: e.updated_at,
        content: { title: e.title, description, start_at: e.start_at, end_at: e.end_at, all_day: e.all_day, location: e.location_name ?? null },
        html: [description],
      });
    }
  });

  // ---- Pages: listing is usually disabled, so walk references to a fixpoint.
  {
    try {
      pageRefs.add((await canvas.get(`/courses/${cid}/front_page`)).url);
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
        pageIdBySlug.set(ref, String(p.page_id)).set(p.url, String(p.page_id));
        await save({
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
          if (knownId && (await markDeleted(`page:${knownId}`))) bump('page', 'deleted');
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
    // Links to pages are known by slug; now that the pages are fetched they can be stored by id.
    for (const [from, slug] of pageLinks) {
      const id = pageIdBySlug.get(slug);
      if (id && from !== `page:${id}`) await addRef(from, `page:${id}`);
    }
    // Pages we knew about that nothing links to any more: check them directly.
    for (const row of await known('page')) {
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
    for (const row of await known('file')) fileIds.add(Number(row.canvas_id));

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
        if (err instanceof CanvasError && err.status === 404) {
          if (await markDeleted(`file:${id}`)) bump('file', 'deleted');
        } else if (err instanceof CanvasError) {
          stats.unavailable.push(`file ${id}: ${err.message}`);
        } else {
          stats.errors.push(`file ${id}: ${(err as Error).message}`);
        }
        continue;
      }

      const contentType: string = f['content-type'] ?? f.content_type ?? 'unknown';
      const prev = await lookup(`file:${id}`);
      let sha: string | null = null;
      let skipped: string | null = null;

      if (prev?.blob_sha && prev.state?.updated_at === f.updated_at && prev.state?.size === f.size && existsSync(blobPath(prev.blob_sha))) {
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

      await save({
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
