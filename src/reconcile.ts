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

import type { DatabaseSync } from 'node:sqlite';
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

function candidates(db: DatabaseSync): Candidate[] {
  const out: Candidate[] = [];

  const canvas = db
    .prepare(
      `SELECT s.id AS source_id, s.course_id, s.kind, r.id AS revision_id, r.content, r.canvas_updated_at, r.fetched_at,
              json_extract(c.raw, '$.time_zone') AS tz
       FROM sources s JOIN courses c ON c.id = s.course_id AND c.enabled = 1
       JOIN revisions r ON r.id = s.current_revision_id
       WHERE s.deleted_at IS NULL AND s.kind IN ('assignment', 'calendar_event')`,
    )
    .all() as any[];
  for (const row of canvas) {
    const c = JSON.parse(row.content);
    const at: string | null = row.kind === 'assignment' ? c.due_at : c.start_at;
    if (!at) continue;
    const tz = row.tz ?? 'America/New_York';
    const local = toLocal(at, tz);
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
      endTime: row.kind === 'calendar_event' && c.end_at && c.end_at !== c.start_at && !c.all_day ? toLocal(c.end_at, tz).time : null,
      confidence: 'canvas',
      priority: /\b(exam|midterm|final)\b/i.test(title) ? 'high' : 'medium',
      quote: row.kind === 'assignment' ? 'Due date set on the assignment in Canvas' : 'Event on the course calendar in Canvas',
      note: null,
      changesEarlierDate: false,
      sourceDate: row.canvas_updated_at ?? row.fetched_at,
    });
  }

  // Only extractions from each source's current revision count.
  const extracted = db
    .prepare(
      `SELECT x.*, s.course_id, c.code, r.content, r.canvas_updated_at, r.fetched_at
       FROM extractions x
       JOIN sources s ON s.id = x.source_id AND s.deleted_at IS NULL AND s.current_revision_id = x.revision_id
       JOIN courses c ON c.id = s.course_id AND c.enabled = 1
       JOIN revisions r ON r.id = x.revision_id`,
    )
    .all() as any[];
  for (const x of extracted) {
    const c = JSON.parse(x.content);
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
      changesEarlierDate: Boolean(x.changes_earlier_date),
      sourceDate: c.posted_at ?? x.canvas_updated_at ?? x.fetched_at,
    });
  }
  // Oldest statements first, so later ones are judged against what was already said.
  return out.sort((a, b) => Number(b.fromCanvas) - Number(a.fromCanvas) || a.sourceDate.localeCompare(b.sourceDate));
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
  };
}

// ---- The run

const ONE_OFF = new Set(['exam', 'quiz', 'assignment', 'project', 'presentation']);
const MAX_MOVE_DAYS = 28;

type Event = { id: number; courseId: number; evidence: Candidate[]; norm: Norm; date: string };

export function reconcile(db: DatabaseSync) {
  const now = new Date().toISOString();
  const codes = new Map((db.prepare('SELECT id, code FROM courses').all() as any[]).map((c) => [c.id as number, c.code as string]));
  const all = candidates(db);

  db.exec('BEGIN');
  try {
    // Existing events, and which statement was attached to which last time.
    const events = new Map<number, Event>();
    for (const e of db.prepare('SELECT id, course_id, title, date FROM events').all() as any[]) {
      events.set(e.id, { id: e.id, courseId: e.course_id, evidence: [], norm: normalize(e.title, codes.get(e.course_id) ?? ''), date: e.date });
    }
    const previous = new Map((db.prepare('SELECT key, event_id FROM event_evidence').all() as any[]).map((r) => [r.key as string, r.event_id as number]));
    db.exec('DELETE FROM event_evidence');

    const insertEvent = db.prepare(
      `INSERT INTO events (course_id, title, type, date, time, end_time, confidence, priority, conflict, gone, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, 0, ?, ?)`,
    );
    let created = 0;
    const createdNow = new Set<number>();
    const attach = (event: Event, c: Candidate) => {
      event.evidence.push(c);
      const r = resolve(event.evidence);
      event.norm = normalize(r.title, codes.get(event.courseId) ?? '');
      event.date = r.date;
    };

    // 1. Statements seen before go back to the event they belonged to.
    const fresh: Candidate[] = [];
    for (const c of all) {
      const event = events.get(previous.get(c.key) ?? -1);
      if (event) attach(event, c);
      else fresh.push(c);
    }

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
        const id = Number(insertEvent.run(c.courseId, c.title, c.type, c.date, c.time, c.endTime, c.confidence, c.priority, now, now).lastInsertRowid);
        events.set(id, { id, courseId: c.courseId, evidence: [c], norm, date: c.date });
        createdNow.add(id);
        created++;
      }
    }

    // 3. Write back what each event now says.
    const current = db.prepare('SELECT title, date, time, end_time FROM events WHERE id = ?');
    const update = db.prepare(
      `UPDATE events SET title=?, type=?, date=?, time=?, end_time=?, confidence=?, priority=?, conflict=?, gone=0, updated_at=?,
              changed_at = CASE WHEN ? THEN ? ELSE changed_at END WHERE id=?`,
    );
    const markGone = db.prepare('UPDATE events SET gone=1, updated_at=? WHERE id=? AND gone=0');
    const insertEvidence = db.prepare(
      `INSERT INTO event_evidence (event_id, key, source_id, extraction_id, from_canvas, title, date, time, end_time, confidence, quote, note, changes_earlier_date, source_date)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    let moved = 0;
    let gone = 0;
    for (const e of events.values()) {
      if (!e.evidence.length) {
        gone += Number(markGone.run(now, e.id).changes);
        continue;
      }
      const r = resolve(e.evidence);
      const before = current.get(e.id) as any;
      // An event still being assembled in this run has not "moved".
      const whenChanged = !createdNow.has(e.id) && (before.date !== r.date || (before.time ?? null) !== r.time);
      const anyChange = whenChanged || before.title !== r.title || (before.end_time ?? null) !== r.endTime;
      if (whenChanged) moved++;
      update.run(r.title, r.type, r.date, r.time, r.endTime, r.confidence, r.priority, r.conflict ? 1 : 0, anyChange ? now : (db.prepare('SELECT updated_at FROM events WHERE id=?').get(e.id) as any).updated_at, whenChanged ? 1 : 0, now, e.id);
      for (const c of e.evidence) {
        insertEvidence.run(e.id, c.key, c.sourceId, c.extractionId, c.fromCanvas ? 1 : 0, c.title, c.date, c.time, c.endTime, c.confidence, c.quote, c.note, c.changesEarlierDate ? 1 : 0, c.sourceDate);
      }
    }
    db.exec('COMMIT');
    return { candidates: all.length, events: [...events.values()].filter((e) => e.evidence.length).length, created, moved, gone };
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}
