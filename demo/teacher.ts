// Plays the teacher on the replay Canvas (demo/replay-canvas.ts) during a demo.
//
//   node demo/teacher.ts courses
//   node demo/teacher.ts list 393 assignment            (or announcement, page, file, module, discussion)
//   node demo/teacher.ts announce 393 "Demo moved" "The final demo has moved to December 16, 2026 at 2:00 PM."
//   node demo/teacher.ts due 393 "Design Document" 2026-12-18 17:00
//   node demo/teacher.ts delete 393 announcement 900000001
//   node demo/teacher.ts revoke | restore                (Canvas stops or resumes accepting the token)
//
// A course is named by its Canvas id or by any part of its code ("393").
// Then press "Check Canvas now" in Easel.

import { toUtc } from '../src/time.ts';

const base = process.env.REPLAY_URL ?? `http://localhost:${process.env.REPLAY_PORT ?? 4410}`;
const control = async (op: unknown) => (await fetch(`${base}/_control`, { method: 'POST', body: JSON.stringify(op) })).json() as Promise<any>;
const fail = (message: string): never => {
  console.error(message);
  process.exit(1);
};

async function course(ref: string | undefined) {
  const all: { id: number; code: string; name: string }[] = await control({ op: 'courses' });
  const hits = all.filter((c) => String(c.id) === ref || (ref && c.code.toLowerCase().includes(ref.toLowerCase())));
  if (hits.length !== 1) fail(`"${ref}" matches ${hits.length} courses. Courses: ${all.map((c) => `${c.code} (${c.id})`).join(', ')}`);
  return hits[0];
}

const [cmd, ...a] = process.argv.slice(2);
if (cmd === 'courses') {
  console.table(await control({ op: 'courses' }));
} else if (cmd === 'list') {
  console.table(await control({ op: 'list', course: (await course(a[0])).id, kind: a[1] ?? 'assignment' }));
} else if (cmd === 'announce') {
  if (!a[2]) fail('announce <course> <title> <message>');
  const c = await course(a[0]);
  const paragraphs = a.slice(2).join(' ').split(/\n+/).map((p) => `<p>${p}</p>`).join('');
  const r = await control({ op: 'add', course: c.id, kind: 'announcement', fields: { title: a[1], message: paragraphs } });
  console.log(`Posted announcement ${r.id} in ${c.code}: "${a[1]}"`);
} else if (cmd === 'due') {
  if (!a[2]) fail('due <course> <part of the assignment name> <YYYY-MM-DD> [HH:MM, default 23:59]');
  const c = await course(a[0]);
  const list: { id: number; title: string }[] = await control({ op: 'list', course: c.id, kind: 'assignment' });
  const hits = list.filter((x) => x.title.toLowerCase().includes(a[1].toLowerCase()));
  if (hits.length !== 1) fail(`"${a[1]}" matches ${hits.length} assignments in ${c.code}: ${list.map((x) => x.title).join('; ')}`);
  const due = toUtc(a[2], a[3] ?? '23:59', 'America/New_York').toISOString().replace('.000Z', 'Z');
  console.log(await control({ op: 'update', course: c.id, kind: 'assignment', id: hits[0].id, fields: { due_at: due } }), `${c.code}: "${hits[0].title}" is now due ${a[2]} ${a[3] ?? '23:59'} Eastern`);
} else if (cmd === 'delete') {
  console.log(await control({ op: 'delete', course: (await course(a[0])).id, kind: a[1], id: Number(a[2]) }));
} else if (cmd === 'revoke' || cmd === 'restore') {
  console.log(await control({ op: cmd }));
} else {
  fail('Commands: courses | list <course> <kind> | announce <course> <title> <message> | due <course> <assignment> <date> [time] | delete <course> <kind> <id> | revoke | restore');
}
