// Stage 3: ask Claude for the dated items in each source revision.
// Runs once per revision per EXTRACTOR_VERSION; unchanged documents cost nothing.

import Anthropic from '@anthropic-ai/sdk';
import { betaZodOutputFormat } from '@anthropic-ai/sdk/helpers/beta/zod';
import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';

/** Bump to re-extract everything after changing the prompt, schema or filters. */
export const EXTRACTOR_VERSION = 1;
const MODEL = process.env.EASEL_MODEL ?? 'claude-opus-5-5';
const CHUNK_CHARS = 60_000;
/** A file with dates on more pages than this is a reference document or sample, not a schedule. */
const MAX_DATE_PAGES = 15;
const CONCURRENCY = 4;

const Item = z.object({
  title: z.string().describe('Short name of the event as a student would call it, e.g. "Midterm 1" or "Homework 3". No course code, no date.'),
  type: z.enum(['exam', 'quiz', 'assignment', 'project', 'presentation', 'schedule_change', 'review_session', 'other']),
  date: z.string().describe('Local calendar date, YYYY-MM-DD'),
  time: z.string().nullable().describe('Local 24-hour start or due time HH:MM, or null if no time is stated'),
  end_time: z.string().nullable().describe('Local 24-hour end time HH:MM if a time range is stated, else null'),
  quote: z.string().describe('The sentence or table row this comes from, copied exactly, at most 240 characters'),
  confidence: z.enum(['high', 'medium', 'low']),
  priority: z.enum(['high', 'medium', 'low']).describe('high: exams and major deliverables; medium: regular graded work; low: optional or informational'),
  changes_earlier_date: z.boolean().describe('True if the text says this replaces a previously announced date (moved, rescheduled, extended, postponed)'),
  note: z.string().nullable().describe('One sentence on why confidence is not high, else null'),
});
const Output = z.object({ items: z.array(Item) });
export type ExtractedItem = z.infer<typeof Item>;

const SYSTEM = `You read material from a university course and list the dated things a student must do or attend.

Include: exams, quizzes, assignment and project deadlines, presentations, review sessions, and one-off changes to the schedule (a cancelled, moved or remote class).
Leave out: the ordinary weekly lecture schedule and lecture topics, recurring office hours, dates that are only about the document itself (publication, revision), and historical or illustrative dates in lecture content.

Dates:
- Give each item one local calendar date. Resolve relative dates ("next Friday", "tomorrow") against the date the source was posted, which you are given.
- When the year is not written, use the year that fits the course term.
- If a written weekday and date disagree for the term's year, or the material looks like it was written for a different term, still list the item but set confidence to low and say why in the note.
- If only a week or a vague period is given ("week 5", "mid-October"), leave the item out.

Confidence: high when the date and what it is for are both stated outright; medium when you had to resolve a relative date or infer the year; low when the text is ambiguous, tentative ("tentatively", "TBD", "subject to change") or inconsistent.

Return an empty list when there is nothing to report. Do not invent items.`;

// ---- Turning stored content into text

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', ndash: '-', mdash: '-', rsquo: "'", lsquo: "'", rdquo: '"', ldquo: '"' };

export function htmlToText(html: string): string {
  return html
    .replace(/<(script|style)\b[\s\S]*?<\/\1>/gi, '')
    .replace(/<\/(td|th)>/gi, ' | ')
    .replace(/<(br|\/p|\/div|\/li|\/tr|\/h[1-6])\b[^>]*>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&([a-z]+);/gi, (m, name) => ENTITIES[name.toLowerCase()] ?? m)
    .replace(/[ \t]+/g, ' ')
    .replace(/\n\s*\n+/g, '\n')
    .trim();
}

const MONTH = '(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sept?(?:ember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)';
/** An explicit calendar date: "Oct 14", "14 October", "10/14", "2026-10-14". */
const EXPLICIT_DATE = new RegExp(`\\b${MONTH}\\.?[ \\u00a0]+\\d{1,2}\\b|\\b\\d{1,2}(?:st|nd|rd|th)?[ \\u00a0]+${MONTH}\\b|\\b(?:1[0-2]|0?[1-9])/(?:3[01]|[12]\\d|0?[1-9])(?:/\\d{2,4})?\\b|\\b20\\d\\d-\\d\\d-\\d\\d\\b`, 'i');
/** Looser: also weekdays and relative words, for short posts where "due Friday" matters. */
const LOOSE_DATE = new RegExp(`${EXPLICIT_DATE.source}|\\b(?:mon|tues?|wed(?:nes)?|thu(?:rs)?|fri|sat(?:ur)?|sun)(?:day)?\\b|\\b(?:today|tonight|tomorrow|next week|this week)\\b`, 'i');

type Job = {
  revisionId: number;
  sourceId: number;
  kind: string;
  title: string;
  course: string;
  term: string;
  timeZone: string;
  posted: string | null;
  chunks: string[];
};

/** Split on page/slide markers, keep only pages that contain an explicit date, and pack them into chunks. */
function fileChunks(text: string): string[] | 'too_many' {
  const pages = text.split(/\n\n(?=\[(?:page|slide) \d+\]\n)/).filter((p) => EXPLICIT_DATE.test(p.replace(/^\[(?:page|slide) \d+\]\n/, '')));
  if (pages.length > MAX_DATE_PAGES) return 'too_many';
  const chunks: string[] = [];
  let current = '';
  for (const page of pages) {
    // A single page longer than a chunk is split by length rather than dropped.
    for (let i = 0; i < page.length; i += CHUNK_CHARS) {
      const piece = page.slice(i, i + CHUNK_CHARS);
      if (current && current.length + piece.length > CHUNK_CHARS) {
        chunks.push(current);
        current = '';
      }
      current += (current ? '\n\n' : '') + piece;
    }
  }
  if (current) chunks.push(current);
  return chunks;
}

/** Every current revision that could hold dates and has not been extracted at this version. */
export function pendingJobs(db: DatabaseSync): { jobs: Job[]; skippedNoDates: number; skippedReference: string[] } {
  const rows = db
    .prepare(
      `SELECT r.id AS revision_id, s.id AS source_id, s.kind, s.title, r.content, r.canvas_updated_at,
              c.code, c.name, c.term, json_extract(c.raw, '$.time_zone') AS tz, t.text AS file_text
       FROM sources s
       JOIN courses c ON c.id = s.course_id AND c.enabled = 1
       JOIN revisions r ON r.id = s.current_revision_id
       LEFT JOIN texts t ON t.blob_sha = r.blob_sha
       WHERE s.deleted_at IS NULL
         AND s.kind IN ('syllabus', 'assignment', 'announcement', 'discussion', 'page', 'file')
         AND NOT EXISTS (SELECT 1 FROM extraction_runs x WHERE x.revision_id = r.id AND x.version = ?)`,
    )
    .all(EXTRACTOR_VERSION) as any[];

  const jobs: Job[] = [];
  let skippedNoDates = 0;
  const skippedReference: string[] = [];
  const skip = db.prepare('INSERT OR REPLACE INTO extraction_runs (revision_id, version, model, status, ran_at) VALUES (?, ?, NULL, ?, ?)');
  for (const row of rows) {
    const c = JSON.parse(row.content);
    let chunks: string[];
    if (row.kind === 'file') {
      const result = fileChunks(row.file_text ?? '');
      if (result === 'too_many') {
        skippedReference.push(`${row.code}: ${row.title}`);
        skip.run(row.revision_id, EXTRACTOR_VERSION, 'reference_document', new Date().toISOString());
        continue;
      }
      chunks = result;
    } else {
      const text = htmlToText(c.description ?? c.message ?? c.body ?? '');
      chunks = LOOSE_DATE.test(text) ? [text] : [];
    }
    if (!chunks.length) {
      skippedNoDates++;
      // Record the skip so the revision is not reconsidered every run.
      skip.run(row.revision_id, EXTRACTOR_VERSION, 'no_dates', new Date().toISOString());
      continue;
    }
    jobs.push({
      revisionId: row.revision_id,
      sourceId: row.source_id,
      kind: row.kind,
      title: row.title,
      course: `${row.code}: ${row.name}`,
      term: row.term ?? 'unknown',
      timeZone: row.tz ?? 'America/New_York',
      posted: c.posted_at ?? row.canvas_updated_at ?? null,
      chunks,
    });
  }
  return { jobs, skippedNoDates, skippedReference };
}

const KIND_WORD: Record<string, string> = { syllabus: 'the course syllabus page', assignment: 'an assignment description', announcement: 'an announcement', discussion: 'a discussion post', page: 'a course page', file: 'an uploaded file' };

function prompt(job: Job, chunk: string, part: number): string {
  let posted = 'unknown';
  if (job.posted) {
    const d = new Date(job.posted);
    posted = new Intl.DateTimeFormat('en-US', { timeZone: job.timeZone, weekday: 'long', year: 'numeric', month: 'long', day: 'numeric' }).format(d);
  }
  return [
    `Course: ${job.course}`,
    `Term: ${job.term}`,
    `Time zone: ${job.timeZone}`,
    `Source: ${KIND_WORD[job.kind]} titled "${job.title}"${job.chunks.length > 1 ? ` (part ${part + 1} of ${job.chunks.length}; only pages that mention a date are included)` : ''}`,
    `${job.kind === 'file' || job.kind === 'page' || job.kind === 'syllabus' ? 'Last modified' : 'Posted'}: ${posted}`,
    '',
    '<source>',
    chunk,
    '</source>',
  ].join('\n');
}

export type Usage = { input: number; output: number; requests: number };

async function extractChunk(client: Anthropic, job: Job, chunk: string, part: number, usage: Usage): Promise<ExtractedItem[]> {
  const response = await client.beta.messages.parse({
    model: MODEL,
    max_tokens: 16000,
    system: SYSTEM,
    messages: [{ role: 'user', content: prompt(job, chunk, part) }],
    output_config: { effort: 'medium', format: betaZodOutputFormat(Output) },
    // If the model declines a request, the API retries it on a fallback model in the same call.
    betas: ['server-side-fallback-2026-07-01'],
    fallbacks: 'default',
  });
  usage.requests++;
  usage.input += response.usage.input_tokens;
  usage.output += response.usage.output_tokens;
  if (response.stop_reason === 'refusal') throw new Error(`model declined (${response.stop_details?.category ?? 'no category'})`);
  if (response.stop_reason === 'max_tokens') throw new Error('response was cut off at max_tokens');
  if (!response.parsed_output) throw new Error('response did not match the schema');
  // Keep only well-formed dates and times; the schema cannot enforce the pattern.
  return response.parsed_output.items.filter((i) => /^\d{4}-\d{2}-\d{2}$/.test(i.date) && !Number.isNaN(Date.parse(i.date))).map((i) => ({
    ...i,
    time: i.time && /^\d{2}:\d{2}$/.test(i.time) ? i.time : null,
    end_time: i.end_time && /^\d{2}:\d{2}$/.test(i.end_time) ? i.end_time : null,
  }));
}

export async function extractAll(db: DatabaseSync, opts: { limit?: number; log?: (line: string) => void } = {}) {
  const log = opts.log ?? console.log;
  const { jobs: all, skippedNoDates, skippedReference } = pendingJobs(db);
  const jobs = opts.limit ? all.slice(0, opts.limit) : all;
  const client = new Anthropic();
  const usage: Usage = { input: 0, output: 0, requests: 0 };
  let items = 0;
  let failed = 0;

  const insertItem = db.prepare(
    `INSERT INTO extractions (revision_id, source_id, title, type, date, time, end_time, quote, confidence, priority, changes_earlier_date, note)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const clearItems = db.prepare('DELETE FROM extractions WHERE revision_id = ?');
  const record = db.prepare('INSERT OR REPLACE INTO extraction_runs (revision_id, version, model, status, error, ran_at) VALUES (?, ?, ?, ?, ?, ?)');

  async function run(job: Job) {
    try {
      const found: ExtractedItem[] = [];
      for (let i = 0; i < job.chunks.length; i++) found.push(...(await extractChunk(client, job, job.chunks[i], i, usage)));
      clearItems.run(job.revisionId);
      for (const it of found) {
        insertItem.run(job.revisionId, job.sourceId, it.title, it.type, it.date, it.time, it.end_time, it.quote, it.confidence, it.priority, it.changes_earlier_date ? 1 : 0, it.note);
      }
      record.run(job.revisionId, EXTRACTOR_VERSION, MODEL, 'ok', null, new Date().toISOString());
      items += found.length;
      log(`  ${String(found.length).padStart(2)} items  ${job.course.split(':')[0]}  ${job.kind}  ${job.title}`);
    } catch (err) {
      failed++;
      // Not recorded as done, so the next run retries it (SRS: Extraction Pending).
      log(`  FAILED  ${job.course.split(':')[0]}  ${job.kind}  ${job.title}: ${(err as Error).message}`);
    }
  }

  const queue = [...jobs];
  await Promise.all(
    Array.from({ length: CONCURRENCY }, async () => {
      for (let job = queue.shift(); job; job = queue.shift()) await run(job);
    }),
  );
  return { considered: all.length, ran: jobs.length, skippedNoDates, skippedReference, items, failed, usage, model: MODEL };
}
