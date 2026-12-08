// Stage 5: the iCalendar feed (RFC 5545) that calendar apps subscribe to.

import type { Sql } from './db.ts';
import { decrypt, encrypt, randomToken, sha256 } from './secrets.ts';
import { toUtc } from './time.ts';

/**
 * The secret in a user's feed URL. Anyone with the URL can read that calendar, so it can be replaced.
 * Stored encrypted (to show the link again) plus a hash (to find the user from a request).
 */
export async function feedToken(sql: Sql, userId: number, rotate = false): Promise<string> {
  const [u] = await sql<{ feed_token_enc: string | null }[]>`SELECT feed_token_enc FROM users WHERE id = ${userId}`;
  if (u?.feed_token_enc && !rotate) return decrypt(u.feed_token_enc);
  const token = randomToken(24);
  await sql`UPDATE users SET feed_token_enc = ${encrypt(token)}, feed_token_hash = ${sha256(token)} WHERE id = ${userId}`;
  return token;
}

export async function userForFeedToken(sql: Sql, token: string): Promise<number | null> {
  const [u] = await sql<{ id: number }[]>`SELECT id FROM users WHERE feed_token_hash = ${sha256(token)}`;
  return u?.id ?? null;
}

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

export async function buildFeed(sql: Sql, userId: number, appUrl: string): Promise<string> {
  const events = await sql<any[]>`SELECT * FROM event_view WHERE user_id = ${userId} AND on_calendar ORDER BY date, time`;
  const sourceRows = await sql<{ event_id: number; title: string; kind: string }[]>`
    SELECT DISTINCT v.event_id, s.title, s.kind, v.from_canvas FROM event_evidence v JOIN sources s ON s.id = v.source_id
    WHERE s.user_id = ${userId} ORDER BY v.from_canvas DESC`;
  const sources = Map.groupBy(sourceRows, (r) => r.event_id);

  const lines = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Easel//Course dates//EN', 'CALSCALE:GREGORIAN', 'METHOD:PUBLISH', 'X-WR-CALNAME:Easel', 'REFRESH-INTERVAL;VALUE=DURATION:PT1H', 'X-PUBLISHED-TTL:PT1H'];
  for (const e of events) {
    const updated = new Date(e.updated_at);
    lines.push('BEGIN:VEVENT');
    // The UID never changes for an event, so an update replaces it in the subscriber's calendar.
    lines.push(`UID:easel-event-${e.id}@easel`);
    lines.push(`DTSTAMP:${stamp(updated)}`);
    lines.push(`LAST-MODIFIED:${stamp(updated)}`);
    lines.push(`SEQUENCE:${Math.floor(updated.getTime() / 1000)}`);
    if (e.time) {
      const start = toUtc(e.date, e.time, e.time_zone);
      const end = e.end_time ? toUtc(e.date, e.end_time, e.time_zone) : start; // a deadline is a moment, as in Canvas's own feed
      lines.push(`DTSTART:${stamp(start)}`, `DTEND:${stamp(end > start ? end : start)}`);
    } else {
      const next = new Date(Date.parse(`${e.date}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);
      lines.push(`DTSTART;VALUE=DATE:${e.date.replaceAll('-', '')}`, `DTEND;VALUE=DATE:${next.replaceAll('-', '')}`);
    }
    lines.push(`SUMMARY:${escapeText(`${e.course_code}: ${e.title}`)}`);
    const from = (sources.get(e.id) ?? []).map((s) => `${s.title} (${s.kind.replace('_', ' ')})`).join('; ');
    const link = `${appUrl}/#/dates/${e.id}`;
    lines.push(`DESCRIPTION:${escapeText([e.course_name, TYPE_LABEL[e.type] ?? 'Event', from ? `From: ${from}` : '', e.conflict ? 'Sources disagree about this date.' : '', link].filter(Boolean).join('\n'))}`);
    lines.push(`URL:${link}`);
    lines.push('END:VEVENT');
  }
  lines.push('END:VCALENDAR');
  return lines.map(fold).join('\r\n') + '\r\n';
}
