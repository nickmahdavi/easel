// Stage 3: ask Claude for the dated items in each source revision.
// Runs once per revision per EXTRACTOR_VERSION; unchanged documents cost nothing.
// Model output is cached by the exact prompt, so users in the same course share it.

import Anthropic from '@anthropic-ai/sdk';
import { betaZodOutputFormat } from '@anthropic-ai/sdk/helpers/beta/zod';
import { z } from 'zod';
import type { Sql } from './db.ts';
import { decrypt, sha256 } from './secrets.ts';
import { isDate, isTime } from './time.ts';

/** Bump to re-extract everything after changing the prompt, schema or filters. */
export const EXTRACTOR_VERSION = 1;
const MODEL = process.env.EASEL_MODEL ?? 'claude-opus-5-5';
const CHUNK_CHARS = 60_000;
/** A file with dates on more pages than this is a reference document or sample, not a schedule. */
const MAX_DATE_PAGES = 15;
const CONCURRENCY = 4;
/** SRS SI-1.3: a failed request is retried up to 3 times with increasing delays. */
const RETRY_DELAYS_MS = [2_000, 6_000, 18_000];
/**
 * A document whose read failed is tried again at later checks (SRS 3.3.2), but not for ever:
 * after this many failed checks it is recorded as `failed` and left alone until the document
 * changes or EXTRACTOR_VERSION is bumped.
 */
export const MAX_ATTEMPTS = 4;
/** Minutes to wait before the next attempt, by the number of attempts made so far. */
const RETRY_WAIT_MINUTES = [0, 0, 60, 240];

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
const OUTPUT_FORMAT = betaZodOutputFormat(Output);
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
    // A number that is not a character (out of range, or NUL, which the database cannot store) is left as written.
    .replace(/&#(\d+);/g, (m, n) => (Number(n) >= 1 && Number(n) <= 0x10ffff ? String.fromCodePoint(Number(n)) : m))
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
type Skip = { revisionId: number; status: 'no_dates' | 'reference_document'; label: string };
/** A revision whose text could not be prepared for reading. Recorded as failed; the others carry on. */
type Broken = { revisionId: number; label: string; error: string };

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

/**
 * Every current revision of a user's that could hold dates and has not been dealt with at this version.
 * Pure: returns what to read and what to skip, writes nothing.
 */
export async function pendingJobs(sql: Sql, userId: number): Promise<{ jobs: Job[]; skips: Skip[]; broken: Broken[] }> {
  const rows = await sql<any[]>`
    SELECT r.id AS revision_id, s.id AS source_id, s.kind, s.title, r.content, r.canvas_updated_at,
           -- For a source Canvas gives no time for (the syllabus), an edit Easel saw happen is dated by when it noticed.
           CASE WHEN EXISTS (SELECT 1 FROM revisions o WHERE o.source_id = s.id AND o.id < r.id) THEN r.fetched_at END AS noticed_at,
           c.code, c.name, c.term, c.time_zone, t.text AS file_text
    FROM sources s
    JOIN courses c ON c.id = s.course_id AND c.enabled
    JOIN revisions r ON r.id = s.current_revision_id
    LEFT JOIN texts t ON t.blob_sha = r.blob_sha
    WHERE s.user_id = ${userId} AND s.deleted_at IS NULL
      AND s.kind IN ('syllabus', 'assignment', 'announcement', 'discussion', 'page', 'file')
      -- not dealt with yet: no record, or a failed read that is due another attempt
      AND NOT EXISTS (
        SELECT 1 FROM extraction_runs x WHERE x.revision_id = r.id AND x.version = ${EXTRACTOR_VERSION}
          AND (x.status <> 'pending' OR x.ran_at + make_interval(mins => CASE WHEN x.attempts <= 1 THEN ${RETRY_WAIT_MINUTES[1]}::int WHEN x.attempts = 2 THEN ${RETRY_WAIT_MINUTES[2]}::int ELSE ${RETRY_WAIT_MINUTES[3]}::int END) > now()))
    ORDER BY r.id`;

  const jobs: Job[] = [];
  const skips: Skip[] = [];
  const broken: Broken[] = [];
  for (const row of rows) {
    const c = row.content;
    const label = `${row.code}: ${row.title}`;
    try {
      let chunks: string[];
      if (row.kind === 'file') {
        const result = fileChunks(row.file_text ?? '');
        if (result === 'too_many') {
          skips.push({ revisionId: row.revision_id, status: 'reference_document', label });
          continue;
        }
        chunks = result;
      } else {
        const text = htmlToText(c.description ?? c.message ?? c.body ?? '');
        chunks = LOOSE_DATE.test(text) ? [text] : [];
      }
      if (!chunks.length) {
        skips.push({ revisionId: row.revision_id, status: 'no_dates', label });
        continue;
      }
      jobs.push({
        revisionId: row.revision_id,
        sourceId: row.source_id,
        kind: row.kind,
        title: row.title,
        course: `${row.code}: ${row.name}`,
        term: row.term ?? 'unknown',
        timeZone: row.time_zone,
        posted: c.posted_at ?? row.canvas_updated_at ?? row.noticed_at ?? null,
        chunks,
      });
    } catch (err) {
      // One source that cannot be turned into text must not stop the account's other documents.
      broken.push({ revisionId: row.revision_id, label, error: (err as Error).message.slice(0, 500) });
    }
  }
  return { jobs, skips, broken };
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

export const promptHash = (job: Job, part: number) => sha256(SYSTEM + '\n---\n' + prompt(job, job.chunks[part], part));

export type Usage = { input: number; output: number; requests: number; cached: number };

/**
 * Keep only real dates and times; the schema cannot enforce the pattern. An item with an
 * impossible date is dropped on its own, so it cannot make the database reject the whole document.
 */
function clean(items: ExtractedItem[]): ExtractedItem[] {
  return items.filter((i) => isDate(i.date)).map((i) => ({ ...i, time: isTime(i.time) ? i.time : null, end_time: isTime(i.end_time) ? i.end_time : null }));
}

/**
 * The most tokens (input plus output) that may be charged to the host's key in one UTC day,
 * across all accounts. Unset or 0: no limit. Accounts with their own key are not affected.
 */
export const HOST_DAILY_TOKENS = Math.max(0, Number(process.env.EASEL_HOST_DAILY_TOKENS ?? 0) || 0);

/** Tokens charged to the host's key so far today (UTC), from the answers recorded in the cache. */
export async function hostTokensToday(sql: Sql): Promise<number> {
  const [row] = await sql<{ n: number }[]>`
    SELECT coalesce(sum(coalesce(input_tokens, 0) + coalesce(output_tokens, 0)), 0)::int AS n FROM extraction_cache
    WHERE own_key IS NOT TRUE AND created_at >= date_trunc('day', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'`;
  return row.n;
}

/** The answer is not in the cache and this run may not call the model. Not a failure. */
class NotCached extends Error {}
/** The model answered, but in a way that asking again will not change. The document is not sent again. */
class WillNotRetry extends Error {}

/** `spent` is today's use of the host key as this run knows it: loaded once, then kept up to date, including requests still in flight. */
type Payer = { userId: number; ownKey: boolean; spent: number | null; warned: boolean };

/** One request to the model, retried on errors that can pass (rate limits, server errors, dropped connections). */
async function ask(client: Anthropic, job: Job, part: number) {
  for (let attempt = 0; ; attempt++) {
    try {
      // `create`, not the SDK's `parse` helper: that one throws on JSON it cannot parse before the
      // stop reason can be looked at, which is exactly what a response cut off at max_tokens is.
      return await client.beta.messages.create({
        model: MODEL,
        max_tokens: 16000,
        system: SYSTEM,
        messages: [{ role: 'user', content: prompt(job, job.chunks[part], part) }],
        output_config: { effort: 'medium', format: OUTPUT_FORMAT },
        // If the model declines a request, the API retries it on a fallback model in the same call.
        betas: ['server-side-fallback-2026-07-01'],
        fallbacks: 'default',
      });
    } catch (err) {
      const status = err instanceof Anthropic.APIError ? err.status : undefined;
      const passing = err instanceof Anthropic.APIConnectionError || status === 429 || (status !== undefined && status >= 500);
      if (!passing || attempt >= RETRY_DELAYS_MS.length) throw err;
      await new Promise((r) => setTimeout(r, RETRY_DELAYS_MS[attempt]));
    }
  }
}

async function extractChunk(sql: Sql, client: () => Anthropic, job: Job, part: number, usage: Usage, cachedOnly: boolean, payer: Payer): Promise<ExtractedItem[]> {
  const hash = promptHash(job, part);
  const [hit] = await sql<{ items: ExtractedItem[] }[]>`SELECT items FROM extraction_cache WHERE prompt_hash = ${hash} AND version = ${EXTRACTOR_VERSION}`;
  if (hit) {
    usage.cached++;
    return clean(hit.items); // checked again on the way out: the cache may hold answers stored before a rule was tightened
  }
  if (cachedOnly) throw new NotCached('not in the cache; left for a paid run');
  // The host's daily limit. A request is counted at an estimate before it is sent, so requests
  // running side by side cannot all slip under the limit, and at its real size afterwards.
  const limited = HOST_DAILY_TOKENS > 0 && !payer.ownKey;
  const estimate = Math.ceil(job.chunks[part].length / 3.5) + 2000;
  if (limited) {
    payer.spent ??= 0;
    if (payer.spent >= HOST_DAILY_TOKENS) {
      if (!payer.warned) console.warn(`the host key's daily limit of ${HOST_DAILY_TOKENS} tokens is reached; documents are left unread until tomorrow (UTC)`);
      payer.warned = true;
      throw new NotCached("the host key's daily limit is reached; left for tomorrow");
    }
    payer.spent += estimate;
  }
  let response: Awaited<ReturnType<typeof ask>>;
  try {
    response = await ask(client(), job, part);
  } catch (err) {
    if (limited) payer.spent! -= estimate; // nothing was charged
    throw err;
  }
  if (limited) payer.spent! += response.usage.input_tokens + response.usage.output_tokens - estimate;
  usage.requests++;
  usage.input += response.usage.input_tokens;
  usage.output += response.usage.output_tokens;
  if (response.stop_reason === 'refusal') throw new WillNotRetry(`model declined (${response.stop_details?.category ?? 'no category'})`);
  if (response.stop_reason === 'max_tokens') throw new WillNotRetry('response was cut off at max_tokens');
  const text = response.content.find((block) => block.type === 'text')?.text;
  let parsed: z.infer<typeof Output>;
  try {
    parsed = OUTPUT_FORMAT.parse(text ?? '');
  } catch {
    throw new Error('response did not match the schema');
  }
  const items = clean(parsed.items);
  await sql`
    INSERT INTO extraction_cache (prompt_hash, version, model, items, input_tokens, output_tokens, user_id, own_key)
    VALUES (${hash}, ${EXTRACTOR_VERSION}, ${MODEL}, ${sql.json(items as any)}, ${response.usage.input_tokens}, ${response.usage.output_tokens}, ${payer.userId}, ${payer.ownKey})
    ON CONFLICT DO NOTHING`;
  return items;
}

/** The key that pays for a user's extraction: their own if they stored one, otherwise the host's. */
async function apiKeyFor(sql: Sql, userId: number): Promise<string | undefined> {
  const [u] = await sql<{ llm_key_enc: string | null }[]>`SELECT llm_key_enc FROM users WHERE id = ${userId}`;
  return u?.llm_key_enc ? decrypt(u.llm_key_enc) : undefined; // undefined: the SDK reads ANTHROPIC_API_KEY
}

export async function extractAll(sql: Sql, userId: number, opts: { limit?: number; cachedOnly?: boolean; log?: (line: string) => void } = {}) {
  const log = opts.log ?? console.log;
  const { jobs: all, skips, broken } = await pendingJobs(sql, userId);
  const jobs = opts.limit ? all.slice(0, opts.limit) : all;
  for (const s of skips) {
    await sql`INSERT INTO extraction_runs (revision_id, version, status) VALUES (${s.revisionId}, ${EXTRACTOR_VERSION}, ${s.status}) ON CONFLICT DO NOTHING`;
  }
  for (const b of broken) {
    // Preparing the same text again would fail the same way, so this is not tried again until the document changes.
    console.error(`could not prepare revision ${b.revisionId} (${b.label}) for reading: ${b.error}`);
    await sql`
      INSERT INTO extraction_runs (revision_id, version, status, error, attempts) VALUES (${b.revisionId}, ${EXTRACTOR_VERSION}, 'failed', ${b.error}, 1)
      ON CONFLICT (revision_id, version) DO UPDATE SET status = 'failed', error = excluded.error, attempts = extraction_runs.attempts + 1, ran_at = now()`;
  }

  // The client is built only if something is not in the cache, so a fully cached run needs no key.
  let anthropic: Anthropic | undefined;
  const apiKey = await apiKeyFor(sql, userId);
  // The SDK's own retries are switched off; `ask` does the retrying the SRS specifies.
  const client = () => (anthropic ??= new Anthropic({ maxRetries: 0, ...(apiKey ? { apiKey } : {}) }));
  const payer: Payer = { userId, ownKey: Boolean(apiKey), spent: null, warned: false };
  // Loaded before any request starts, so that checking the limit and counting a request is one step with nothing awaited in between.
  if (HOST_DAILY_TOKENS > 0 && !payer.ownKey && !opts.cachedOnly) payer.spent = await hostTokensToday(sql);
  const usage: Usage = { input: 0, output: 0, requests: 0, cached: 0 };
  let items = 0;
  let failed = 0;
  let waiting = 0;

  async function run(job: Job) {
    try {
      const found: ExtractedItem[] = [];
      for (let i = 0; i < job.chunks.length; i++) found.push(...(await extractChunk(sql, client, job, i, usage, Boolean(opts.cachedOnly), payer)));
      await sql.begin(async (tx) => {
        await tx`DELETE FROM extractions WHERE revision_id = ${job.revisionId}`;
        for (const it of found) {
          await tx`INSERT INTO extractions (revision_id, source_id, title, type, date, time, end_time, quote, confidence, priority, changes_earlier_date, note)
                   VALUES (${job.revisionId}, ${job.sourceId}, ${it.title}, ${it.type}, ${it.date}, ${it.time}, ${it.end_time}, ${it.quote}, ${it.confidence}, ${it.priority}, ${it.changes_earlier_date}, ${it.note})`;
        }
        await tx`
          INSERT INTO extraction_runs (revision_id, version, status, model, prompt_hashes)
          VALUES (${job.revisionId}, ${EXTRACTOR_VERSION}, 'ok', ${MODEL}, ${job.chunks.map((_, i) => promptHash(job, i))})
          ON CONFLICT (revision_id, version) DO UPDATE SET status = 'ok', model = excluded.model, prompt_hashes = excluded.prompt_hashes, error = NULL, ran_at = now()`;
      });
      items += found.length;
      log(`  ${String(found.length).padStart(2)} items  ${job.course.split(':')[0]}  ${job.kind}  ${job.title}`);
    } catch (err) {
      if (err instanceof NotCached) {
        waiting++; // unread until a run that is allowed to call the model
        return;
      }
      failed++;
      // SRS 3.3.2: mark the document Extraction Pending, log the failure, retry on a later cycle.
      // Not for ever: MAX_ATTEMPTS failed checks, or an answer that asking again cannot change, and it is `failed`.
      const message = (err as Error).message.slice(0, 500);
      const [run] = await sql<{ status: string; attempts: number }[]>`
        INSERT INTO extraction_runs (revision_id, version, status, error, attempts)
        VALUES (${job.revisionId}, ${EXTRACTOR_VERSION}, ${err instanceof WillNotRetry || MAX_ATTEMPTS <= 1 ? 'failed' : 'pending'}, ${message}, 1)
        ON CONFLICT (revision_id, version) DO UPDATE SET
          attempts = extraction_runs.attempts + 1,
          status = CASE WHEN ${err instanceof WillNotRetry} OR extraction_runs.attempts + 1 >= ${MAX_ATTEMPTS} THEN 'failed' ELSE 'pending' END,
          error = excluded.error, ran_at = now()
        RETURNING status, attempts`;
      const gaveUp = run.status === 'failed';
      console.error(`extraction failed for revision ${job.revisionId} (${job.title}), attempt ${run.attempts}${gaveUp ? ', will not be tried again' : ''}: ${message}`);
      log(`  FAILED  ${job.course.split(':')[0]}  ${job.kind}  ${job.title}: ${message}`);
    }
  }

  const queue = [...jobs];
  await Promise.all(
    Array.from({ length: CONCURRENCY }, async () => {
      for (let job = queue.shift(); job; job = queue.shift()) await run(job);
    }),
  );
  return { considered: all.length, ran: jobs.length, skipped: skips, items, failed, waiting, usage, model: MODEL };
}
