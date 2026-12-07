// Stage 5: the iCalendar feed (RFC 5545) that calendar apps subscribe to.

import { randomBytes } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { toUtc } from './time.ts';

/** The secret in the feed URL. Anyone with the URL can read the calendar, so it can be replaced. */
export function feedToken(db: DatabaseSync, rotate = false): string {
  const row = db.prepare("SELECT value FROM settings WHERE key = 'feed_token'").get() as { value: string } | undefined;
  if (row && !rotate) return row.value;
  const token = randomBytes(24).toString('hex');
  db.prepare("INSERT INTO settings (key, value) VALUES ('feed_token', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(token);
  return token;
}

/**
 * An event as shown to the user: their edits applied over what the sources say.
 * Low-confidence events stay off the calendar until confirmed; rejected and vanished ones are left out.
 */
export const EVENT_VIEW = `
  SELECT e.id, e.course_id, c.code AS course_code, c.name AS course_name,
         json_extract(c.raw, '$.time_zone') AS time_zone,
         coalesce(e.user_title, e.title) AS title, e.type,
         coalesce(e.user_date, e.date) AS date,
         CASE WHEN e.user_time IS NOT NULL THEN nullif(e.user_time, '') ELSE e.time END AS time,
         CASE WHEN e.user_time IS NOT NULL OR e.user_date IS NOT NULL THEN NULL ELSE e.end_time END AS end_time,
         e.confidence, e.priority, e.conflict, e.gone, e.user_status,
         (e.user_title IS NOT NULL OR e.user_date IS NOT NULL OR e.user_time IS NOT NULL) AS edited,
         e.title AS source_title, e.date AS source_date, e.time AS source_time,
         e.created_at, e.updated_at, e.changed_at, e.viewed_at,
         (e.user_status IS NULL AND e.gone = 0 AND (e.confidence = 'low' OR e.conflict = 1)) AS needs_review,
         (coalesce(e.user_status, '') <> 'rejected' AND (e.gone = 0 OR e.user_status = 'confirmed')
           AND (e.confidence <> 'low' OR e.user_status = 'confirmed')) AS on_calendar
  FROM events e JOIN courses c ON c.id = e.course_id`;

const escapeText = (s: string) => s.replace(/\\/g, '\\\\').replace(/;/g, '\\;').replace(/,/g, '\\,').replace(/\r?\n/g, '\\n');

/** Lines longer than 75 octets must be folded with CRLF + space. */
function fold(line: string): string {
  const bytes = Buffer.from(line, 'utf8');
  if (bytes.length <= 75) return line;
  const parts: string[] = [];
  let start = 0;
  let limit = 75;
  while (start < bytes.length) {
    let end = Math.min(start + limit, bytes.length);
    while (end < bytes.length && (bytes[end] & 0xc0) === 0x80) end--; // don't split a UTF-8 character
    parts.push(bytes.subarray(start, end).toString('utf8'));
    start = end;
    limit = 74; // continuation lines carry a leading space
  }
  return parts.join('\r\n ');
}

const stamp = (d: Date) => d.toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
const TYPE_LABEL: Record<string, string> = { exam: 'Exam', quiz: 'Quiz', assignment: 'Assignment', project: 'Project', presentation: 'Presentation', schedule_change: 'Schedule change', review_session: 'Review session', other: 'Event' };

export function buildFeed(db: DatabaseSync, appUrl: string): string {
  const events = db.prepare(`SELECT * FROM (${EVENT_VIEW}) WHERE on_calendar = 1 ORDER BY date, time`).all() as any[];
  const sources = db.prepare(
    `SELECT DISTINCT s.title, s.kind FROM event_evidence v JOIN sources s ON s.id = v.source_id WHERE v.event_id = ? ORDER BY v.from_canvas DESC`,
  );

  const lines = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Easel//Course dates//EN', 'CALSCALE:GREGORIAN', 'METHOD:PUBLISH', 'X-WR-CALNAME:Easel', 'REFRESH-INTERVAL;VALUE=DURATION:PT1H', 'X-PUBLISHED-TTL:PT1H'];
  for (const e of events) {
    const tz = e.time_zone ?? 'America/New_York';
    const updated = new Date(e.updated_at);
    lines.push('BEGIN:VEVENT');
    // The UID never changes for an event, so an update replaces it in the subscriber's calendar.
    lines.push(`UID:easel-event-${e.id}@easel`);
    lines.push(`DTSTAMP:${stamp(updated)}`);
    lines.push(`LAST-MODIFIED:${stamp(updated)}`);
    lines.push(`SEQUENCE:${Math.floor(updated.getTime() / 1000)}`);
    if (e.time) {
      const start = toUtc(e.date, e.time, tz);
      const end = e.end_time ? toUtc(e.date, e.end_time, tz) : start; // a deadline is a moment, as in Canvas's own feed
      lines.push(`DTSTART:${stamp(start)}`, `DTEND:${stamp(end > start ? end : start)}`);
    } else {
      const next = new Date(Date.parse(`${e.date}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);
      lines.push(`DTSTART;VALUE=DATE:${e.date.replaceAll('-', '')}`, `DTEND;VALUE=DATE:${next.replaceAll('-', '')}`);
    }
    lines.push(`SUMMARY:${escapeText(`${e.course_code}: ${e.title}`)}`);
    const from = (sources.all(e.id) as any[]).map((s) => `${s.title} (${s.kind.replace('_', ' ')})`).join('; ');
    const link = `${appUrl}/#/dates/${e.id}`;
    lines.push(`DESCRIPTION:${escapeText([e.course_name, TYPE_LABEL[e.type] ?? 'Event', from ? `From: ${from}` : '', e.conflict ? 'Sources disagree about this date.' : '', link].filter(Boolean).join('\n'))}`);
    lines.push(`URL:${link}`);
    lines.push('END:VEVENT');
  }
  lines.push('END:VCALENDAR');
  return lines.map(fold).join('\r\n') + '\r\n';
}
