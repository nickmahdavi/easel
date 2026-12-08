// A stand-in for Canvas, serving the fixture course from docs/FUNCTIONAL_TESTS.md
// section 5 (TEST 101). It implements only the endpoints src/sync.ts and
// src/server.ts call, with the same shapes and the same refusals the real CWRU
// courses give (Files listing 403, Pages listing 404).
//
//   import { startMockCanvas } from './mock-canvas.ts'
//   node tests/mock-canvas.ts            (standalone; MOCK_CANVAS_PORT, default 4400)
//
// "The teacher" is the control interface: mock.control({op, ...}) or POST /_control.

import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { toLocal, toUtc } from '../src/time.ts';

const TZ = 'America/New_York';
export const TOKEN_A = 'mock-token-student-a-0000000000';
export const TOKEN_B = 'mock-token-student-b-0000000000';
const COURSE = 1001;

type Kind = 'assignment' | 'announcement' | 'page' | 'module' | 'syllabus' | 'file';
export type ControlOp =
  | { op: 'reset' }
  | { op: 'update'; kind: Kind; id: number; fields: Record<string, any> }
  | { op: 'add'; kind: 'assignment' | 'announcement'; fields: Record<string, any> }
  /** A new file. `fields.pages` (one string per page) makes a PDF; otherwise `fields.base64` supplies the bytes. Reachable once something links to it. */
  | { op: 'add'; kind: 'file'; fields: { display_name: string; 'content-type'?: string; pages?: string[]; base64?: string } }
  /** A new item in a module, e.g. `{ title, type: 'File', content_id }` or `{ title, type: 'Page', page_url }`. */
  | { op: 'add'; kind: 'module_item'; module_id: number; fields: Record<string, any> }
  | { op: 'delete'; kind: Exclude<Kind, 'syllabus'>; id: number }
  | { op: 'revoke'; token: string }
  | { op: 'restore'; token: string }
  /** The next `times` API requests fail with `status`. With `match`, only requests whose path contains it (e.g. '/assignments'). */
  | { op: 'fail'; status: number; times: number; match?: string }
  | { op: 'requests' };

// ---- Minimal PDF writer: one Helvetica text page per string, lines split on \n.

function pdf(pages: string[]): Buffer {
  const esc = (s: string) => s.replace(/[\\()]/g, (c) => '\\' + c);
  const objects: string[] = [];
  const add = (body: string) => objects.push(body);
  const n = pages.length;
  // 1 catalog, 2 pages, 3 font, then per page: page object, content stream
  add('<< /Type /Catalog /Pages 2 0 R >>');
  add(`<< /Type /Pages /Count ${n} /Kids [${pages.map((_, i) => `${4 + i * 2} 0 R`).join(' ')}] >>`);
  add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>');
  for (const [i, text] of pages.entries()) {
    const lines = text.split('\n');
    const stream = `BT /F1 12 Tf 72 720 Td 16 TL ${lines.map((l) => `(${esc(l)}) Tj T*`).join(' ')} ET`;
    add(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents ${5 + i * 2} 0 R >>`);
    add(`<< /Length ${Buffer.byteLength(stream)} >>\nstream\n${stream}\nendstream`);
  }
  let out = '%PDF-1.4\n';
  const offsets: number[] = [];
  objects.forEach((body, i) => {
    offsets.push(Buffer.byteLength(out));
    out += `${i + 1} 0 obj\n${body}\nendobj\n`;
  });
  const xref = Buffer.byteLength(out);
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('')}`;
  out += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(out, 'latin1');
}

// A 1x1 PNG.
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');

// ---- The fixture

type FileEntry = { id: number; display_name: string; 'content-type': string; bytes: Buffer; updated_at: string; folder_id: number };
type State = {
  syllabus: string;
  assignments: any[];
  topics: any[]; // announcements (is_announcement) and discussions
  pages: any[];
  modules: any[];
  files: FileEntry[];
};

export async function startMockCanvas(opts: { port?: number; today?: string } = {}) {
  const port = opts.port ?? 4400;
  const url = `http://localhost:${port}`;
  const D = opts.today ?? toLocal(new Date(), TZ).date;

  /** Calendar date of D+offset. */
  const date = (offset: number) => new Date(Date.parse(`${D}T12:00:00Z`) + offset * 86_400_000).toISOString().slice(0, 10);
  /** "Monday, December 21, 2026" */
  const long = (offset: number) => new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', weekday: 'long', month: 'long', day: 'numeric', year: 'numeric' }).format(new Date(`${date(offset)}T12:00:00Z`));
  /** "December 21, 2026" */
  const plain = (offset: number) => new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', month: 'long', day: 'numeric', year: 'numeric' }).format(new Date(`${date(offset)}T12:00:00Z`));
  const at = (offset: number, time: string) => toUtc(date(offset), time, TZ).toISOString().replace('.000Z', 'Z');
  const created = at(-20, '09:00');
  const fileLink = (id: number, name: string) => `<a class="instructure_file_link" href="${url}/courses/${COURSE}/files/${id}?verifier=mockverifier${id}&wrap=1" data-api-endpoint="${url}/api/v1/courses/${COURSE}/files/${id}">${name}</a>`;

  const assignment = (id: number, name: string, due: string | null, description: string, submission: any) => ({
    id, name, description, due_at: due, unlock_at: null, lock_at: null, points_possible: 10, submission_types: ['online_upload'],
    is_quiz_assignment: false, locked_for_user: false, updated_at: created, html_url: `${url}/courses/${COURSE}/assignments/${id}`,
    submission: { workflow_state: 'unsubmitted', submitted_at: null, graded_at: null, score: null, grade: null, late: false, missing: false, excused: false, ...submission },
  });
  const announcement = (id: number, title: string, message: string, posted: string) => ({
    id, title, message, posted_at: posted, delayed_post_at: null, last_reply_at: null, is_announcement: true, read_state: 'unread', locked_for_user: false,
    author: { display_name: 'Teacher' }, attachments: [], html_url: `${url}/courses/${COURSE}/discussion_topics/${id}`,
  });

  function fixture(): State {
    return {
      syllabus: [
        `<p>Midterm Exam: ${long(14)}, 10:00 to 11:15 AM.</p>`,
        `<p>Homework 5 is due ${plain(10)}.</p>`,
        `<p>Final project presentations are tentatively ${plain(30)}, subject to change.</p>`,
        `<p>Diagnostic exam: ${plain(-4)}, in class.</p>`,
      ].join('\n'),
      assignments: [
        assignment(2001, 'Homework 1', at(7, '23:59'), `<p>See the ${fileLink(4001, 'Project Guidelines.pdf')} before you start.</p>`, {}),
        assignment(2002, 'Homework 2', at(-3, '23:59'), '<p>Problems 1 to 4.</p>', { missing: true }),
        assignment(2003, 'Homework 3', at(-5, '23:59'), '<p>Problems 5 to 8.</p>', { workflow_state: 'graded', submitted_at: at(-6, '20:00'), graded_at: at(-4, '09:00'), score: 9, grade: '9' }),
        assignment(2004, 'Homework 4', at(-2, '23:59'), '<p>Problems 9 to 12.</p>', { workflow_state: 'submitted', submitted_at: at(-1, '08:00'), late: true }),
        assignment(2005, 'Homework 5', null, '<p>Problems 13 to 16.</p>', {}),
      ],
      topics: [
        announcement(3001, 'Quiz 1', `<p>Quiz 1 will be held in class on ${plain(9)}.</p>`, at(-2, '10:00')),
        announcement(3002, 'Welcome', '<p>Welcome to the course. Please read the syllabus.</p>', at(-10, '10:00')),
      ],
      pages: [
        { page_id: 5001, url: 'course-policies', title: 'Course Policies', body: `<p>Attendance is expected. Late work loses one point per day.</p><p>${fileLink(4002, 'diagram.png')}</p>`, updated_at: created, front_page: false, locked_for_user: false, html_url: `${url}/courses/${COURSE}/pages/course-policies` },
      ],
      modules: [
        {
          id: 6001, name: 'Week 1', position: 1, unlock_at: null,
          items: [
            { id: 6101, title: 'Course Policies', type: 'Page', page_url: 'course-policies', indent: 0 },
            { id: 6102, title: 'Project Guidelines.pdf', type: 'File', content_id: 4001, indent: 0 },
            { id: 6103, title: 'Standards Reference.pdf', type: 'File', content_id: 4003, indent: 0 },
          ],
        },
      ],
      files: [
        { id: 4001, display_name: 'Project Guidelines.pdf', 'content-type': 'application/pdf', folder_id: 1, updated_at: created,
          bytes: pdf(['Project Guidelines\nWork in teams of three.\nChoose a topic from the list on Canvas.', `Schedule\nThe project proposal is due ${plain(21)} at 5:00 PM.\nSubmit one PDF per team.`]) },
        { id: 4002, display_name: 'diagram.png', 'content-type': 'image/png', folder_id: 1, updated_at: created, bytes: PNG },
        { id: 4003, display_name: 'Standards Reference.pdf', 'content-type': 'application/pdf', folder_id: 1, updated_at: created,
          bytes: pdf(Array.from({ length: 20 }, (_, i) => `Standards Reference, section ${i + 1}\nRevised March ${i + 1}, 2019.\nThis section describes requirement ${i + 1}.`)) },
      ],
    };
  }

  let state = fixture();
  let nextId = 9001;
  const revoked = new Set<string>();
  let failing: { status: number; times: number; match?: string } = { status: 500, times: 0 };
  let log: { method: string; path: string; token: string | null }[] = [];
  const now = () => new Date().toISOString();

  const collection = (kind: Kind): any[] =>
    kind === 'assignment' ? state.assignments : kind === 'announcement' ? state.topics : kind === 'page' ? state.pages : kind === 'module' ? state.modules : state.files;
  const idOf = (kind: Kind, o: any) => (kind === 'page' ? o.page_id : o.id);

  function control(op: ControlOp): any {
    switch (op.op) {
      case 'reset':
        state = fixture();
        revoked.clear();
        failing = { status: 500, times: 0 };
        log = [];
        return { ok: true };
      case 'update': {
        if (op.kind === 'syllabus') {
          state.syllabus = op.fields.body;
          return { ok: true };
        }
        const item = collection(op.kind).find((o) => idOf(op.kind, o) === op.id);
        if (!item) return { error: `no ${op.kind} ${op.id}` };
        const { pages, ...fields } = op.fields;
        Object.assign(item, fields, { updated_at: now() });
        if (op.kind === 'file' && pages) item.bytes = pdf(pages);
        return { ok: true };
      }
      case 'add': {
        const id = nextId++;
        if (op.kind === 'file') {
          const bytes = op.fields.pages ? pdf(op.fields.pages) : Buffer.from(op.fields.base64 ?? '', 'base64');
          state.files.push({ id, display_name: op.fields.display_name, 'content-type': op.fields['content-type'] ?? (op.fields.pages ? 'application/pdf' : 'application/octet-stream'), folder_id: 1, updated_at: now(), bytes });
          return { id };
        }
        if (op.kind === 'module_item') {
          const module = state.modules.find((m) => m.id === op.module_id);
          if (!module) return { error: `no module ${op.module_id}` };
          module.items.push({ id, indent: 0, ...op.fields });
          return { id };
        }
        if (op.kind === 'assignment') state.assignments.push({ ...assignment(id, 'New assignment', null, '', {}), updated_at: now(), ...op.fields });
        else state.topics.push({ ...announcement(id, 'New announcement', '', now()), ...op.fields });
        return { id };
      }
      case 'delete': {
        const list = collection(op.kind);
        const i = list.findIndex((o) => idOf(op.kind, o) === op.id);
        if (i < 0) return { error: `no ${op.kind} ${op.id}` };
        list.splice(i, 1);
        return { ok: true };
      }
      case 'revoke':
        revoked.add(op.token);
        return { ok: true };
      case 'restore':
        revoked.delete(op.token);
        return { ok: true };
      case 'fail':
        failing = { status: op.status, times: op.times, match: op.match };
        return { ok: true };
      case 'requests':
        return log;
    }
  }

  // ---- Canvas API

  const send = (res: ServerResponse, status: number, body: unknown) => {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
  };
  const fileJson = (f: FileEntry) => ({
    id: f.id, display_name: f.display_name, filename: f.display_name, 'content-type': f['content-type'], size: f.bytes.length, folder_id: f.folder_id,
    updated_at: f.updated_at, modified_at: f.updated_at, locked_for_user: false, url: `${url}/files/${f.id}/download?download_frd=1&verifier=mockverifier${f.id}`,
  });

  async function body(req: IncomingMessage): Promise<any> {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c);
    return chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
  }

  async function handle(req: IncomingMessage, res: ServerResponse) {
    const u = new URL(req.url ?? '/', url);
    const p = u.pathname;
    let m: RegExpExecArray | null;

    if (p === '/_control' && req.method === 'POST') return send(res, 200, control(await body(req)));

    // File bytes: the verifier in the URL is the credential, as on real Canvas.
    if ((m = /^\/files\/(\d+)\/download$/.exec(p))) {
      const f = state.files.find((x) => x.id === Number(m![1]));
      if (!f || !u.searchParams.get('verifier')) return send(res, 404, { message: 'not found' });
      res.writeHead(200, { 'content-type': f['content-type'], 'content-length': f.bytes.length });
      return res.end(f.bytes);
    }
    if (!p.startsWith('/api/v1/')) return send(res, 404, { message: 'not found' });

    const token = /^Bearer (.+)$/.exec(req.headers.authorization ?? '')?.[1] ?? null;
    log.push({ method: req.method ?? 'GET', path: p + u.search, token });
    if (failing.times > 0 && (!failing.match || p.includes(failing.match))) {
      failing.times--;
      return send(res, failing.status, { message: failing.status === 429 ? 'Rate Limit Exceeded' : 'mock failure' });
    }
    if (!token || (token !== TOKEN_A && token !== TOKEN_B) || revoked.has(token)) return send(res, 401, { errors: [{ message: 'Invalid access token.' }] });
    const enrolled = token === TOKEN_A;
    const api = p.slice('/api/v1'.length);

    if (api === '/users/self') return send(res, 200, enrolled ? { id: 1, name: 'Student A' } : { id: 2, name: 'Student B' });
    if (api === '/courses') {
      if (!enrolled) return send(res, 200, []);
      return send(res, 200, [{
        id: COURSE, course_code: 'TEST 101', name: 'Easel Test Course', time_zone: TZ, default_view: 'modules',
        term: { id: 1, name: `Test Term ${D.slice(0, 4)}`, start_at: at(-60, '00:00'), end_at: at(120, '00:00') },
        enrollments: [{ type: 'student' }], syllabus_body: state.syllabus,
      }]);
    }
    if (api === '/calendar_events') return send(res, 200, []);

    // Everything else is inside the course, which only Student A can see.
    if (!(m = /^\/courses\/(\d+)(\/.*)?$/.exec(api)) && !(m = /^(\/files\/\d+)$/.exec(api))) return send(res, 404, { message: 'not found' });
    if (!enrolled) return send(res, 403, { message: 'user not authorized to perform that action' });
    const rest = m[2] ?? m[1];
    if (api.startsWith('/courses/') && Number(m[1]) !== COURSE) return send(res, 404, { message: 'not found' });

    if (rest === '/assignments') return send(res, 200, state.assignments);
    if (rest === '/discussion_topics') {
      const only = u.searchParams.get('only_announcements') === 'true';
      return send(res, 200, state.topics.filter((t) => Boolean(t.is_announcement) === only));
    }
    if (rest === '/modules') return send(res, 200, state.modules);
    if ((m = /^\/modules\/(\d+)\/items$/.exec(rest))) return send(res, 200, state.modules.find((x) => x.id === Number(m![1]))?.items ?? []);
    if (rest === '/front_page') return send(res, 404, { message: 'No front page has been set' });
    if (rest === '/pages') return send(res, 404, { message: 'That page has been disabled for this course' });
    if ((m = /^\/pages\/(.+)$/.exec(rest))) {
      const ref = decodeURIComponent(m[1]);
      const page = state.pages.find((x) => x.url === ref || `page_id:${x.page_id}` === ref);
      return page ? send(res, 200, page) : send(res, 404, { message: 'not found' });
    }
    if (rest === '/files') return send(res, 403, { message: 'user not authorized to perform that action' });
    if ((m = /^\/files\/(\d+)$/.exec(rest))) {
      const f = state.files.find((x) => x.id === Number(m![1]));
      return f ? send(res, 200, fileJson(f)) : send(res, 404, { message: 'not found' });
    }
    return send(res, 404, { message: 'not found' });
  }

  const server = createServer((req, res) => {
    handle(req, res).catch((err) => send(res, 500, { message: String(err) }));
  });
  await new Promise<void>((resolve, reject) => server.once('error', reject).listen(port, '127.0.0.1', resolve));

  return {
    url,
    /** Calendar date (YYYY-MM-DD, America/New_York) of D+offset. */
    date,
    control,
    close: () => new Promise<void>((resolve) => (server.closeAllConnections(), server.close(() => resolve()))),
  };
}

// Standalone: node tests/mock-canvas.ts
if (process.argv[1] && import.meta.filename === process.argv[1]) {
  const mock = await startMockCanvas({ port: Number(process.env.MOCK_CANVAS_PORT ?? 4400), today: process.env.MOCK_CANVAS_TODAY });
  console.log(`Mock Canvas on ${mock.url} (D = ${mock.date(0)}). Tokens: ${TOKEN_A} (enrolled), ${TOKEN_B} (not enrolled).`);
}
