// Stage 4: turn candidate dates into events.
//
// A candidate is one statement of a date: either a due date set in Canvas, or
// an item the model extracted from a document. Several candidates can describe
// the same real event (the syllabus, the assignment, and an announcement that
// moves it). This stage groups them, decides which one wins, and keeps each
// event's identity stable across runs so calendar apps never see duplicates.
//
// It is deterministic and uses no LLM. User decisions (confirm, reject, edits)
// live in their own columns and are never overwritten here.

import type { Sql } from './db.ts';
import { toLocal } from './time.ts';

type Confidence = 'canvas' | 'high' | 'medium' | 'low';
const RANK: Record<Confidence, number> = { low: 0, medium: 1, high: 2, canvas: 3 };

type Candidate = {
  /** Stable name for this statement, so it re-attaches to the same event next run. */
  key: string;
  courseId: number;
  sourceId: number;
  revisionId: number;
  extractionId: number | null;
  fromCanvas: boolean;
  title: string;
  type: string;
  date: string;
  time: string | null;
  endTime: string | null;
  confidence: Confidence;
  priority: string;
  quote: string;
  note: string | null;
  changesEarlierDate: boolean;
  /** When the source said this: post date, or last update in Canvas. Newer statements win. */
  sourceDate: string;
};

// ---- Title matching

const SYNONYMS: [RegExp, string][] = [
  [/\b(homework|hw|assignment|problem set|pset)s?\b/g, 'hw'],
  [/\bmid[- ]?term( exam| test)?\b/g, 'midterm'],
  [/\bfinal( exam| test)\b/g, 'final'],
  [/\b(exam|test)s?\b/g, 'exam'],
  [/\bquiz(zes)?\b/g, 'quiz'],
];
const STOP = new Set(['due', 'date', 'deadline', 'the', 'a', 'an', 'of', 'for', 'on', 'in', 'to', 'and', 'is', 'submission', 'submit', 'part']);

type Norm = { words: Set<string>; numbers: Set<string>; head: string; text: string };

export function normalize(title: string, courseCode: string): Norm {
  let t = title.toLowerCase().replace(courseCode.toLowerCase(), ' ');
  for (const [re, word] of SYNONYMS) t = t.replace(re, word);
  const tokens = t
    .replace(/([a-z])(\d)/g, '$1 $2') // "hw3" -> "hw 3"
    .replace(/[^a-z0-9]+/g, ' ')
    .split(' ')
    .filter((w) => w && !STOP.has(w));
  const words = new Set(tokens.filter((w) => !/^\d+$/.test(w)));
  const numbers = new Set(tokens.filter((w) => /^\d+$/.test(w)).map((n) => String(Number(n))));
  const head = tokens.find((w) => !/^\d+$/.test(w)) ?? '';
  return { words, numbers, head, text: [...words].sort().join(' ') + '#' + [...numbers].sort().join(',') };
}

const sameSet = (a: Set<string>, b: Set<string>) => a.size === b.size && [...a].every((x) => b.has(x));

/** For two statements about the same day: do the titles plausibly name the same thing? */
function looseMatch(a: Norm, b: Norm): number {
  if (a.numbers.size && b.numbers.size && !sameSet(a.numbers, b.numbers)) return 0; // "HW 3" is never "HW 4"
  if (!a.words.size || !b.words.size) return a.text === b.text ? 1 : 0;
  const shared = [...a.words].filter((w) => b.words.has(w)).length;
  const jaccard = shared / (a.words.size + b.words.size - shared);
  // "Assignment 3 project section" names Assignment 3; "Exam 1" does not name "Assignment - Exam 1 Review".
  const subset = shared === Math.min(a.words.size, b.words.size) && a.head === b.head;
  return jaccard >= 0.5 || subset ? jaccard + 0.01 : 0;
}

// ---- Candidates

/**
 * When a document said what it says. Canvas gives a time for posts and files but none for the
 * syllabus. For a version Easel saw being edited, the time it noticed is right to within one
 * check. For the version that was already there when Easel first looked, its age is unknown:
 * treating it as "just now" would make an old syllabus outrank every Canvas due date, so it
 * is dated to the start of the course instead.
 */
function statedAt(x: { content: any; canvas_updated_at: string | null; fetched_at: string; first_revision: boolean; course_began: string | null }): string {
  if (x.content.posted_at) return new Date(x.content.posted_at).toISOString();
  if (x.canvas_updated_at) return x.canvas_updated_at;
  if (x.first_revision && x.course_began && !Number.isNaN(Date.parse(x.course_began))) return new Date(x.course_began).toISOString();
  return x.fetched_at;
}

async function candidates(sql: Sql, userId: number): Promise<Candidate[]> {
  const out: Candidate[] = [];

  const canvas = await sql<any[]>`
    SELECT s.id AS source_id, s.course_id, s.kind, r.id AS revision_id, r.content, r.canvas_updated_at, r.fetched_at, c.time_zone AS tz
    FROM sources s JOIN courses c ON c.id = s.course_id AND c.enabled
    JOIN revisions r ON r.id = s.current_revision_id
    WHERE s.user_id = ${userId} AND s.deleted_at IS NULL AND s.kind IN ('assignment', 'calendar_event')`;
  for (const row of canvas) {
    const c = row.content;
    const at: string | null = row.kind === 'assignment' ? c.due_at : c.start_at;
    if (!at) continue;
    const local = toLocal(at, row.tz);
    const title: string = c.name ?? c.title;
    out.push({
      key: `canvas:${row.source_id}`,
      courseId: row.course_id,
      sourceId: row.source_id,
      revisionId: row.revision_id,
      extractionId: null,
      fromCanvas: true,
      title,
      type: row.kind === 'calendar_event' ? 'other' : /\b(exam|midterm|final)\b/i.test(title) ? 'exam' : c.is_quiz || /\bquiz\b/i.test(title) ? 'quiz' : 'assignment',
      date: local.date,
      time: c.all_day ? null : local.time,
      endTime: row.kind === 'calendar_event' && c.end_at && c.end_at !== c.start_at && !c.all_day ? toLocal(c.end_at, row.tz).time : null,
      confidence: 'canvas',
      priority: /\b(exam|midterm|final)\b/i.test(title) ? 'high' : 'medium',
      quote: row.kind === 'assignment' ? 'Due date set on the assignment in Canvas' : 'Event on the course calendar in Canvas',
      note: null,
      changesEarlierDate: false,
      sourceDate: row.canvas_updated_at ?? row.fetched_at,
    });
  }

  // Extractions count from the newest revision of each source that has been read. Usually that
  // is the current revision. While an edited document waits to be read (or a read has failed,
  // for now or for good), what its previous version said stands, so its dates do not vanish
  // from the calendar.
  const extracted = await sql<any[]>`
    SELECT x.*, s.course_id, c.code, r.content, r.canvas_updated_at, r.fetched_at,
           NOT EXISTS (SELECT 1 FROM revisions o WHERE o.source_id = s.id AND o.id < r.id) AS first_revision,
           coalesce(c.raw->>'created_at', c.raw->'term'->>'start_at') AS course_began
    FROM extractions x
    JOIN sources s ON s.id = x.source_id AND s.deleted_at IS NULL
     AND x.revision_id = (SELECT max(er.revision_id) FROM extraction_runs er JOIN revisions r2 ON r2.id = er.revision_id
                          WHERE r2.source_id = s.id AND er.status NOT IN ('pending', 'failed'))
    JOIN courses c ON c.id = s.course_id AND c.enabled
    JOIN revisions r ON r.id = x.revision_id
    WHERE s.user_id = ${userId}
    ORDER BY x.id`;
  for (const x of extracted) {
    out.push({
      key: `x:${x.source_id}:${normalize(x.title, x.code).text}:${x.date}`,
      courseId: x.course_id,
      sourceId: x.source_id,
      revisionId: x.revision_id,
      extractionId: x.id,
      fromCanvas: false,
      title: x.title,
      type: x.type,
      date: x.date,
      time: x.time,
      endTime: x.end_time,
      confidence: x.confidence,
      priority: x.priority,
      quote: x.quote,
      note: x.note,
      changesEarlierDate: x.changes_earlier_date,
      sourceDate: statedAt(x),
    });
  }
  // The same sentence can be extracted twice from one document; keep one statement per key.
  const unique = [...new Map(out.map((c) => [c.key, c])).values()];
  // Oldest statements first, so later ones are judged against what was already said.
  return unique.sort((a, b) => Number(b.fromCanvas) - Number(a.fromCanvas) || a.sourceDate.localeCompare(b.sourceDate));
}

// ---- Deciding what an event says, given its evidence

/** The statement that wins: Canvas, unless a newer source explicitly says the date changed; otherwise the newest. */
function winner(evidence: Candidate[]): Candidate {
  const canvas = evidence.find((e) => e.fromCanvas);
  const newestFirst = [...evidence].sort((a, b) => b.sourceDate.localeCompare(a.sourceDate) || RANK[b.confidence] - RANK[a.confidence]);
  if (canvas) {
    const override = newestFirst.find((e) => !e.fromCanvas && e.changesEarlierDate && e.date !== canvas.date && e.sourceDate > canvas.sourceDate);
    return override ?? canvas;
  }
  return newestFirst.find((e) => e.changesEarlierDate) ?? newestFirst[0];
}

function resolve(evidence: Candidate[]) {
  const win = winner(evidence);
  const agreeing = evidence.filter((e) => e.date === win.date);
  const canvas = evidence.find((e) => e.fromCanvas);
  const titled = canvas ?? win;
  const withTime = win.time ? win : agreeing.find((e) => e.time);
  const confidence = agreeing.reduce<Confidence>((best, e) => (RANK[e.confidence] > RANK[best] ? e.confidence : best), win.confidence);
  // A disagreement needs a human unless it is simply "Canvas is newer than the document".
  const disagreeing = evidence.filter((e) => e.date !== win.date);
  const conflict = disagreeing.length > 0 && !(win.fromCanvas && disagreeing.every((e) => e.sourceDate <= win.sourceDate));
  return {
    title: titled.title,
    type: win.type === 'schedule_change' && canvas ? canvas.type : win.type,
    date: win.date,
    time: withTime?.time ?? null,
    endTime: withTime?.endTime ?? null,
    confidence,
    priority: evidence.some((e) => e.priority === 'high') ? 'high' : evidence.some((e) => e.priority === 'medium') ? 'medium' : 'low',
    conflict,
    /** The shown date is the one set in Canvas, not one a document overrode it with. */
    canvasDated: win.fromCanvas,
  };
}

// ---- The run

const ONE_OFF = new Set(['exam', 'quiz', 'assignment', 'project', 'presentation']);
const MAX_MOVE_DAYS = 28;

type Event = { id: number; courseId: number; evidence: Candidate[]; norm: Norm; date: string };

export async function reconcile(sql: Sql, userId: number) {
  const codes = new Map((await sql<{ id: number; code: string }[]>`SELECT id, code FROM courses WHERE user_id = ${userId}`).map((c) => [c.id, c.code]));
  const all = await candidates(sql, userId);

  return sql.begin(async (tx) => {
    // Existing events, and which statement was attached to which last time.
    const events = new Map<number, Event>();
    const before = new Map<number, { title: string; date: string; time: string | null; end_time: string | null }>();
    // Events of a switched-off course are left exactly as they are, evidence included, so they
    // are whole again the moment the course is switched back on.
    for (const e of await tx<any[]>`
      SELECT e.id, e.course_id, e.title, e.date, e.time, e.end_time FROM events e JOIN courses c ON c.id = e.course_id AND c.enabled WHERE e.user_id = ${userId}`) {
      events.set(e.id, { id: e.id, courseId: e.course_id, evidence: [], norm: normalize(e.title, codes.get(e.course_id) ?? ''), date: e.date });
      before.set(e.id, e);
    }
    const previous = new Map(
      (await tx<{ key: string; event_id: number }[]>`SELECT k.key, k.event_id FROM event_keys k JOIN events e ON e.id = k.event_id WHERE e.user_id = ${userId}`).map((r) => [r.key, r.event_id]),
    );
    await tx`DELETE FROM event_evidence WHERE event_id IN (SELECT e.id FROM events e JOIN courses c ON c.id = e.course_id AND c.enabled WHERE e.user_id = ${userId})`;

    let created = 0;
    const createdNow = new Set<number>();
    const attached = new Map<string, number>(); // statement key -> event, remembered in event_keys
    const attach = (event: Event, c: Candidate) => {
      attached.set(c.key, event.id);
      event.evidence.push(c);
      const r = resolve(event.evidence);
      event.norm = normalize(r.title, codes.get(event.courseId) ?? '');
      event.date = r.date;
    };

    // 1. Statements seen before go back to the event they belonged to.
    let fresh: Candidate[] = [];
    for (const c of all) {
      const event = events.get(previous.get(c.key) ?? -1);
      if (event) attach(event, c);
      else fresh.push(c);
    }

    // 1b. A statement whose date was edited. A document statement's key ends in its date, so
    // an edit ("due the 10th" becomes "due the 12th") looks like one statement vanishing and a
    // new one appearing. When one source has exactly one vanished and one new statement under
    // the same title, it is the same statement: it stays on its event, which keeps its UID and
    // the user's decisions and is marked as moved.
    const withoutDate = (key: string) => key.slice(0, key.lastIndexOf(':') + 1);
    const present = new Set(all.map((c) => c.key));
    const vanished = new Map<string, Set<number>>();
    for (const [key, eventId] of previous) {
      if (!key.startsWith('x:') || present.has(key)) continue;
      vanished.set(withoutDate(key), (vanished.get(withoutDate(key)) ?? new Set()).add(eventId));
    }
    const freshCount = new Map<string, number>();
    for (const c of fresh) if (!c.fromCanvas) freshCount.set(withoutDate(c.key), (freshCount.get(withoutDate(c.key)) ?? 0) + 1);
    fresh = fresh.filter((c) => {
      const prefix = withoutDate(c.key);
      const old = vanished.get(prefix);
      if (c.fromCanvas || old?.size !== 1 || freshCount.get(prefix) !== 1) return true;
      const event = events.get([...old][0]);
      if (!event) return true;
      attach(event, c);
      return false;
    });

    // 2. New statements: join an event that says the same thing, or start one.
    for (const c of fresh) {
      const norm = normalize(c.title, codes.get(c.courseId) ?? '');
      const inCourse = [...events.values()].filter((e) => e.courseId === c.courseId && e.evidence.length > 0);
      // Two Canvas items are never the same event.
      const eligible = inCourse.filter((e) => !(c.fromCanvas && e.evidence.some((x) => x.fromCanvas)));

      // Same day, similar title.
      let best: Event | undefined;
      let bestScore = 0;
      for (const e of eligible) {
        if (e.date !== c.date) continue;
        const score = looseMatch(norm, e.norm);
        if (score > bestScore) (best = e), (bestScore = score);
      }
      // Different day, identical title, and exactly one such event: the date moved or the sources disagree.
      // Only for one-off graded things. "Office hours cancelled" on two days is two events, not one that moved.
      if (!best && !c.fromCanvas && ONE_OFF.has(c.type)) {
        const same = eligible.filter(
          (e) => e.norm.text === norm.text && Math.abs(Date.parse(e.date) - Date.parse(c.date)) <= MAX_MOVE_DAYS * 86_400_000 && !e.evidence.some((x) => x.revisionId === c.revisionId),
        );
        if (same.length === 1) best = same[0];
      }

      if (best) {
        attach(best, c);
      } else {
        const [{ id }] = await tx<{ id: number }[]>`
          INSERT INTO events (user_id, course_id, title, type, date, time, end_time, confidence, priority)
          VALUES (${userId}, ${c.courseId}, ${c.title}, ${c.type}, ${c.date}, ${c.time}, ${c.endTime}, ${c.confidence}, ${c.priority}) RETURNING id`;
        events.set(id, { id, courseId: c.courseId, evidence: [c], norm, date: c.date });
        attached.set(c.key, id);
        createdNow.add(id);
        created++;
      }
    }

    // 3. Write back what each event now says.
    let moved = 0;
    let gone = 0;
    for (const e of events.values()) {
      if (!e.evidence.length) {
        gone += (await tx`UPDATE events SET gone = true, updated_at = now() WHERE id = ${e.id} AND NOT gone`).count;
        continue;
      }
      const r = resolve(e.evidence);
      const was = before.get(e.id);
      // An event still being assembled in this run has not "moved".
      const whenChanged = Boolean(was) && !createdNow.has(e.id) && (was!.date !== r.date || (was!.time ?? null) !== r.time);
      const anyChange = !was || whenChanged || was.title !== r.title || (was.end_time ?? null) !== r.endTime;
      if (whenChanged) moved++;
      await tx`
        UPDATE events SET title = ${r.title}, type = ${r.type}, date = ${r.date}, time = ${r.time}, end_time = ${r.endTime},
               confidence = ${r.confidence}, priority = ${r.priority}, conflict = ${r.conflict}, canvas_dated = ${r.canvasDated}, gone = false,
               updated_at = CASE WHEN ${anyChange} THEN now() ELSE updated_at END,
               changed_at = CASE WHEN ${whenChanged} THEN now() ELSE changed_at END
        WHERE id = ${e.id}`;
      for (const c of e.evidence) {
        await tx`
          INSERT INTO event_evidence (event_id, key, source_id, extraction_id, from_canvas, title, date, time, end_time, confidence, quote, note, changes_earlier_date, source_date)
          VALUES (${e.id}, ${c.key}, ${c.sourceId}, ${c.extractionId}, ${c.fromCanvas}, ${c.title}, ${c.date}, ${c.time}, ${c.endTime}, ${c.confidence}, ${c.quote}, ${c.note}, ${c.changesEarlierDate}, ${c.sourceDate})`;
      }
    }
    for (const [key, eventId] of attached) {
      await tx`INSERT INTO event_keys (key, event_id) VALUES (${key}, ${eventId}) ON CONFLICT (key) DO UPDATE SET event_id = excluded.event_id`;
    }
    return { candidates: all.length, events: [...events.values()].filter((e) => e.evidence.length).length, created, moved, gone };
  });
}
