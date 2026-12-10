// A stand-in for Canvas that serves a snapshot of real courses (demo/snapshot.ts),
// so Easel can be demonstrated without a Canvas token. It answers the same
// endpoints src/sync.ts calls, in Canvas's shapes, for every course in the
// snapshot. File bytes come from the file store by their hash.
//
//   node demo/replay-canvas.ts          REPLAY_PORT (4410), REPLAY_SNAPSHOT (data/demo/snapshot.json),
//                                       REPLAY_URL (the address Easel reaches it at, if not localhost)
//
// Any request with the demo token is accepted (DEMO_TOKEN below). Addresses
// that are Canvas's own web pages (/courses/...), which Easel links to as
// "Open in Canvas", are redirected to the real Canvas.
//
// "The teacher" is the control interface, POST /_control (see demo/teacher.ts):
// post an announcement, change a due date, edit or delete anything, revoke the
// token. Changes last until the server is restarted.

import { createReadStream, existsSync, readFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { resolve } from 'node:path';
import { blobPath } from '../src/files.ts';

export const DEMO_TOKEN = 'easel-demo-token-0000000000';

type Kind = 'assignment' | 'announcement' | 'discussion' | 'page' | 'module' | 'file' | 'event';
export type TeacherOp =
  | { op: 'courses' }
  | { op: 'list'; course: number; kind: Kind }
  | { op: 'update'; course: number; kind: Kind | 'syllabus'; id?: number; fields: Record<string, any> }
  | { op: 'add'; course: number; kind: 'assignment' | 'announcement'; fields: Record<string, any> }
  | { op: 'delete'; course: number; kind: Kind; id: number }
  | { op: 'revoke' }
  | { op: 'restore' }
  | { op: 'requests' };

type Course = { course: any; assignments: any[]; topics: any[]; modules: any[]; events: any[]; pages: any[]; files: any[] };

export async function startReplayCanvas(opts: { port?: number; snapshot?: string; url?: string } = {}) {
  const port = opts.port ?? 4410;
  const url = (opts.url ?? `http://localhost:${port}`).replace(/\/+$/, '');
  const path = resolve(opts.snapshot ?? 'data/demo/snapshot.json');
  if (!existsSync(path)) throw new Error(`No snapshot at ${path}. Run: node demo/snapshot.ts`);
  const snapshot: { canvasBase: string; student: string | null; courses: Course[] } = JSON.parse(readFileSync(path, 'utf8'));
  const courses = new Map<number, Course>(snapshot.courses.map((c) => [c.course.id, c]));

  let revoked = false;
  let nextId = 900_000_001;
  let log: { path: string; at: string }[] = [];
  const now = () => new Date().toISOString().replace(/\.\d+Z$/, 'Z');

  const list = (c: Course, kind: Kind): any[] =>
    kind === 'assignment' ? c.assignments
    : kind === 'announcement' ? c.topics.filter((t) => t.is_announcement)
    : kind === 'discussion' ? c.topics.filter((t) => !t.is_announcement)
    : kind === 'page' ? c.pages
    : kind === 'module' ? c.modules
    : kind === 'event' ? c.events
    : c.files;
  const idOf = (kind: Kind, o: any) => (kind === 'page' ? o.page_id : o.id);
  const titleOf = (o: any) => o.name ?? o.title ?? o.display_name;

  function control(op: TeacherOp): any {
    if (op.op === 'courses') return [...courses.values()].map((c) => ({ id: c.course.id, code: c.course.course_code, name: c.course.name }));
    if (op.op === 'revoke') return ((revoked = true), { ok: true });
    if (op.op === 'restore') return ((revoked = false), { ok: true });
    if (op.op === 'requests') return log;
    const c = courses.get(op.course);
    if (!c) return { error: `no course ${op.course}` };
    switch (op.op) {
      case 'list':
        return list(c, op.kind).map((o) => ({ id: idOf(op.kind, o), title: titleOf(o), due_at: o.due_at, posted_at: o.posted_at }));
      case 'update': {
        if (op.kind === 'syllabus') return ((c.course.syllabus_body = op.fields.body), { ok: true });
        const item = list(c, op.kind).find((o) => idOf(op.kind as Kind, o) === op.id);
        if (!item) return { error: `no ${op.kind} ${op.id}` };
        Object.assign(item, op.fields, { updated_at: now() });
        return { ok: true };
      }
      case 'add': {
        const id = nextId++;
        const base = `${snapshot.canvasBase}/courses/${op.course}`;
        if (op.kind === 'assignment') {
          c.assignments.push({
            id, name: 'New assignment', description: '', due_at: null, unlock_at: null, lock_at: null, points_possible: 10, submission_types: ['online_upload'],
            is_quiz_assignment: false, locked_for_user: false, updated_at: now(), html_url: `${base}/assignments/${id}`,
            submission: { workflow_state: 'unsubmitted', submitted_at: null, graded_at: null, score: null, grade: null, late: false, missing: false, excused: false },
            ...op.fields,
          });
        } else {
          c.topics.push({
            id, title: 'New announcement', message: '', posted_at: now(), delayed_post_at: null, last_reply_at: null, is_announcement: true, read_state: 'unread',
            locked_for_user: false, author: { display_name: 'Instructor' }, attachments: [], html_url: `${base}/discussion_topics/${id}`,
            ...op.fields,
          });
        }
        return { id };
      }
      case 'delete': {
        const owner = op.kind === 'announcement' || op.kind === 'discussion' ? c.topics : list(c, op.kind);
        const i = owner.findIndex((o) => idOf(op.kind, o) === op.id);
        if (i < 0) return { error: `no ${op.kind} ${op.id}` };
        owner.splice(i, 1);
        return { ok: true };
      }
    }
  }

  // ---- Canvas API

  const send = (res: ServerResponse, status: number, body: unknown) => {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
  };
  /** A file as Canvas describes it. A file Easel never had the bytes of has no download address, as a locked file has none. */
  const fileJson = ({ _sha, _skipped, ...f }: any) => ({
    ...f,
    locked_for_user: !_sha && _skipped === 'locked',
    url: _sha || _skipped === 'media' || _skipped === 'too large' ? `${url}/files/${f.id}/download?download_frd=1&verifier=replay${f.id}` : null,
  });
  const topicJson = (t: any) => ({ ...t, attachments: (t.attachments ?? []).map(fileJson) });
  const findFile = (id: number) => {
    for (const c of courses.values()) {
      const f = c.files.find((x) => x.id === id);
      if (f) return f;
    }
  };

  async function body(req: IncomingMessage): Promise<any> {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c);
    return chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
  }

  async function handle(req: IncomingMessage, res: ServerResponse) {
    const u = new URL(req.url ?? '/', url);
    const p = u.pathname;
    let m: RegExpExecArray | null;

    if (p === '/_control' && req.method === 'POST') {
      // The teacher's controls are for the machine the demo runs on.
      if (!['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress ?? '')) return send(res, 403, { message: 'local only' });
      return send(res, 200, control(await body(req)));
    }

    // File bytes: the verifier in the address is the credential, as on real Canvas.
    if ((m = /^\/files\/(\d+)\/download$/.exec(p))) {
      const f = findFile(Number(m[1]));
      if (!f?._sha || !u.searchParams.get('verifier') || !existsSync(blobPath(f._sha))) return send(res, 404, { message: 'not found' });
      res.writeHead(200, { 'content-type': f['content-type'] ?? 'application/octet-stream' });
      return void createReadStream(blobPath(f._sha)).on('error', () => res.destroy()).pipe(res);
    }
    if (!p.startsWith('/api/v1/')) {
      // Canvas's own pages: send the browser to the real Canvas.
      if (p.startsWith('/courses/')) return void res.writeHead(302, { location: snapshot.canvasBase + p + u.search }).end();
      return send(res, 404, { message: 'not found' });
    }

    log.push({ path: p + u.search, at: now() });
    const token = /^Bearer (.+)$/.exec(req.headers.authorization ?? '')?.[1] ?? null;
    if (token !== DEMO_TOKEN || revoked) return send(res, 401, { errors: [{ message: 'Invalid access token.' }] });
    const api = p.slice('/api/v1'.length);

    if (api === '/users/self') return send(res, 200, { id: 1, name: snapshot.student ?? 'Demo Student' });
    if (api === '/courses') return send(res, 200, [...courses.values()].map((c) => c.course));
    if (api === '/calendar_events') {
      const id = Number(/^course_(\d+)$/.exec(u.searchParams.get('context_codes[]') ?? '')?.[1]);
      return send(res, 200, courses.get(id)?.events ?? []);
    }
    if ((m = /^\/files\/(\d+)$/.exec(api))) {
      const f = findFile(Number(m[1]));
      return f ? send(res, 200, fileJson(f)) : send(res, 404, { message: 'not found' });
    }

    if (!(m = /^\/courses\/(\d+)(\/.*)?$/.exec(api))) return send(res, 404, { message: 'not found' });
    const c = courses.get(Number(m[1]));
    if (!c) return send(res, 404, { message: 'not found' });
    const rest = m[2] ?? '';

    if (rest === '/assignments') return send(res, 200, c.assignments);
    if (rest === '/discussion_topics') {
      const only = u.searchParams.get('only_announcements') === 'true';
      return send(res, 200, c.topics.filter((t) => Boolean(t.is_announcement) === only).map(topicJson));
    }
    if (rest === '/modules') return send(res, 200, c.modules);
    if ((m = /^\/modules\/(\d+)\/items$/.exec(rest))) return send(res, 200, c.modules.find((x) => x.id === Number(m![1]))?.items ?? []);
    if (rest === '/front_page') {
      const front = c.pages.find((x) => x.front_page);
      return front ? send(res, 200, front) : send(res, 404, { message: 'No front page has been set' });
    }
    if (rest === '/pages') return send(res, 200, c.pages.map(({ body: _body, ...page }) => page));
    if ((m = /^\/pages\/(.+)$/.exec(rest))) {
      const ref = decodeURIComponent(m[1]);
      const page = c.pages.find((x) => x.url === ref || `page_id:${x.page_id}` === ref);
      return page ? send(res, 200, page) : send(res, 404, { message: 'not found' });
    }
    if (rest === '/files') return send(res, 200, c.files.map(fileJson));
    if ((m = /^\/files\/(\d+)$/.exec(rest))) {
      const f = c.files.find((x) => x.id === Number(m![1]));
      return f ? send(res, 200, fileJson(f)) : send(res, 404, { message: 'not found' });
    }
    return send(res, 404, { message: 'not found' });
  }

  const server = createServer((req, res) => {
    handle(req, res).catch((err) => send(res, 500, { message: String(err) }));
  });
  await new Promise<void>((done, fail) => server.once('error', fail).listen(port, process.env.REPLAY_HOST ?? '127.0.0.1', done));

  return {
    url,
    control,
    courses: () => control({ op: 'courses' }) as { id: number; code: string; name: string }[],
    close: () => new Promise<void>((done) => (server.closeAllConnections(), server.close(() => done()))),
  };
}

// Standalone: node demo/replay-canvas.ts
if (process.argv[1] && import.meta.filename === process.argv[1]) {
  const replay = await startReplayCanvas({ port: Number(process.env.REPLAY_PORT ?? 4410), snapshot: process.env.REPLAY_SNAPSHOT, url: process.env.REPLAY_URL });
  console.log(`Replay Canvas on ${replay.url}: ${replay.courses().map((c) => c.code).join(', ')}.`);
  console.log(`Token to paste into Easel's Settings: ${DEMO_TOKEN}`);
}
