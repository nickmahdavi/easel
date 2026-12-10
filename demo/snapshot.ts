// Writes a snapshot of one account's Canvas material, in the shapes the Canvas
// API returns, for demo/replay-canvas.ts to serve.
//
//   node demo/snapshot.ts [--email someone@case.edu] [--out data/demo/snapshot.json]
//
// It reads Easel's own database (DATABASE_URL, default the local one) and
// needs no Canvas token. The snapshot holds real course material: it is
// written under data/, which is not in the repository. File bytes are not
// copied; the replay server reads them from the file store by their hash.

import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { connect } from '../src/db.ts';
import { hasBlob } from '../src/files.ts';

const arg = (name: string) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : undefined;
};
const out = resolve(arg('out') ?? 'data/demo/snapshot.json');
const sql = connect();

const [user] = arg('email')
  ? await sql`SELECT id, name, canvas_base_url FROM users WHERE email = ${arg('email')!}`
  : await sql`SELECT id, name, canvas_base_url FROM users WHERE canvas_base_url IS NOT NULL ORDER BY id LIMIT 1`;
if (!user) throw new Error('No such account, or it has never connected Canvas.');

const canvasBase: string = user.canvas_base_url;
const courses = await sql`SELECT id, canvas_id, raw FROM courses WHERE user_id = ${user.id} ORDER BY id`;
const snapshot: any = { exportedAt: new Date().toISOString(), canvasBase, student: user.name, courses: [] };
const count: Record<string, number> = {};

for (const c of courses) {
  const rows = await sql<any[]>`
    SELECT s.kind, s.canvas_id, s.title, s.html_url, s.state, r.content, r.blob_sha, r.canvas_updated_at
    FROM sources s JOIN revisions r ON r.id = s.current_revision_id
    WHERE s.course_id = ${c.id} AND s.deleted_at IS NULL ORDER BY s.id`;
  const iso = (d: Date | string | null) => (d ? new Date(d).toISOString().replace('.000Z', 'Z') : null);
  const of = (kind: string) => rows.filter((r) => r.kind === kind);
  for (const r of rows) count[r.kind] = (count[r.kind] ?? 0) + 1;

  // Files first: announcements carry their attachments as whole file objects.
  const files = of('file').map((r) => ({
    id: Number(r.canvas_id),
    display_name: r.content.name,
    filename: r.content.name,
    'content-type': r.content.content_type,
    size: r.content.size,
    folder_id: r.state?.folder_id ?? null,
    updated_at: r.state?.updated_at ?? iso(r.canvas_updated_at),
    modified_at: r.content.modified_at ?? r.state?.updated_at ?? iso(r.canvas_updated_at),
    // Not part of Canvas's answer: where the replay server finds the bytes, and why Easel had none.
    _sha: r.blob_sha && hasBlob(r.blob_sha) ? r.blob_sha : null,
    _skipped: r.state?.skipped ?? null,
  }));
  const fileById = new Map(files.map((f) => [f.id, f]));

  const topics = [...of('announcement'), ...of('discussion')].map((r) => {
    const posted = r.content.posted_at ?? null;
    const updated = iso(r.canvas_updated_at);
    return {
      id: Number(r.canvas_id),
      title: r.content.title,
      message: r.content.message,
      posted_at: posted,
      delayed_post_at: null,
      // Easel dates a topic by its last reply when there is one.
      last_reply_at: updated && posted && Date.parse(updated) !== Date.parse(posted) ? updated : null,
      is_announcement: r.kind === 'announcement',
      read_state: r.state?.read_state ?? 'read',
      locked_for_user: r.state?.locked_for_user ?? false,
      author: r.content.author ? { display_name: r.content.author } : null,
      user_name: r.content.author ?? null,
      attachments: (r.content.attachments ?? []).map((a: any) => fileById.get(a.id) ?? { id: a.id, display_name: a.name, 'content-type': 'unknown', size: 0, updated_at: null, _sha: null, _skipped: 'locked' }),
      html_url: r.html_url,
    };
  });

  snapshot.courses.push({
    course: { ...c.raw, syllabus_body: of('syllabus')[0]?.content.body ?? null },
    assignments: of('assignment').map((r) => ({
      id: Number(r.canvas_id),
      name: r.content.name,
      description: r.content.description,
      due_at: r.content.due_at,
      unlock_at: r.content.unlock_at,
      lock_at: r.content.lock_at,
      points_possible: r.content.points_possible,
      submission_types: r.content.submission_types,
      is_quiz_assignment: r.content.is_quiz,
      locked_for_user: r.state?.locked_for_user,
      submission: r.state?.submission ?? undefined,
      updated_at: iso(r.canvas_updated_at),
      html_url: r.html_url,
    })),
    topics,
    modules: of('module').map((r) => ({
      id: Number(r.canvas_id),
      name: r.content.name,
      position: r.content.position,
      unlock_at: r.content.unlock_at,
      items: (r.content.items ?? []).map((i: any, n: number) => ({ id: Number(r.canvas_id) * 1000 + n, ...i })),
    })),
    events: of('calendar_event').map((r) => ({
      id: Number(r.canvas_id),
      title: r.content.title,
      description: r.content.description,
      start_at: r.content.start_at,
      end_at: r.content.end_at,
      all_day: r.content.all_day,
      location_name: r.content.location,
      updated_at: iso(r.canvas_updated_at),
      html_url: r.html_url,
    })),
    pages: of('page').map((r) => ({
      page_id: Number(r.canvas_id),
      url: r.state?.url,
      title: r.content.title,
      body: r.content.body,
      front_page: r.state?.front_page ?? false,
      locked_for_user: r.state?.locked_for_user ?? false,
      updated_at: iso(r.canvas_updated_at),
      html_url: r.html_url,
    })),
    files,
  });
}

mkdirSync(dirname(out), { recursive: true });
writeFileSync(out, JSON.stringify(snapshot));
console.log(`Wrote ${out}: ${snapshot.courses.length} courses; ${Object.entries(count).map(([k, n]) => `${n} ${k}`).join(', ')}.`);
await sql.end();
