export type Kind = 'assignment' | 'announcement' | 'file' | 'page' | 'module' | 'discussion' | 'syllabus' | 'calendar_event';

export type Course = { id: number; code: string; name: string; term: string | null; enabled: number; counts: Partial<Record<Kind, number>> };

export type SourceRow = {
  id: number;
  key: string;
  kind: Kind;
  title: string;
  html_url: string | null;
  deleted_at: string | null;
  first_seen_at: string;
  blob_sha: string | null;
  revisions: number;
  date: string | null;
  content_type: string | null;
  size: number | null;
  submission: { workflow_state: string; submitted_at: string | null; late: boolean; missing: boolean } | null;
};

export type Revision = { id: number; sync_id: number; content: Record<string, any>; blob_sha: string | null; canvas_updated_at: string | null; fetched_at: string };
export type Link = { id: number; key: string; kind: Kind; title: string; deleted_at: string | null };
export type Source = {
  id: number;
  key: string;
  kind: Kind;
  course_id: number;
  course_code: string;
  title: string;
  html_url: string | null;
  state: Record<string, any> | null;
  deleted_at: string | null;
  first_seen_at: string;
  last_seen_at: string;
  revisions: Revision[];
  linksTo: Link[];
  linkedFrom: Link[];
};

export type Change = { type: 'added' | 'changed' | 'removed'; at: string; id: number; kind: Kind; title: string; course_id: number; revision_id: number | null };
export type SyncStatus = { running: boolean; course: string | null; error: string | null; unread: number; autoExtract: boolean; last: { id: number; started_at: string; finished_at: string } | null };

export type EventType = 'exam' | 'quiz' | 'assignment' | 'project' | 'presentation' | 'schedule_change' | 'review_session' | 'other';
export type CourseEvent = {
  id: number;
  course_id: number;
  course_code: string;
  course_name: string;
  time_zone: string | null;
  title: string;
  type: EventType;
  date: string; // local YYYY-MM-DD
  time: string | null; // local HH:MM in the course's zone; null = all day
  end_time: string | null;
  starts_at: string | null; // UTC instant when timed
  confidence: 'canvas' | 'high' | 'medium' | 'low';
  conflict: number;
  gone: number;
  user_status: 'confirmed' | 'rejected' | null;
  edited: number;
  source_title: string;
  source_date: string;
  source_time: string | null;
  changed_at: string | null;
  viewed_at: string | null;
  needs_review: number;
  on_calendar: number;
  sources: number;
  submission: { submitted: boolean; graded: boolean; late: boolean; missing: boolean } | null;
};
export type Evidence = {
  from_canvas: number;
  title: string;
  date: string;
  time: string | null;
  confidence: string;
  quote: string;
  note: string | null;
  changes_earlier_date: number;
  source_date: string;
  source_id: number;
  source_kind: Kind;
  source_title: string;
};
export type EventDetail = CourseEvent & { evidence: Evidence[] };
export type EventPatch = { status?: 'confirmed' | 'rejected' | null; title?: string | null; date?: string | null; time?: string | null; viewed?: boolean };

export const TYPE_LABEL: Record<EventType, string> = {
  exam: 'Exam', quiz: 'Quiz', assignment: 'Assignment', project: 'Project', presentation: 'Presentation',
  schedule_change: 'Schedule change', review_session: 'Review session', other: 'Event',
};

async function post<T>(path: string, body?: unknown): Promise<T> {
  const res = await fetch(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
  if (!res.ok) throw new Error((await res.json().catch(() => null))?.error ?? `Request failed (${res.status})`);
  return res.json();
}

async function get<T>(path: string): Promise<T> {
  const res = await fetch(path);
  if (!res.ok) throw new Error((await res.json().catch(() => null))?.error ?? `Request failed (${res.status})`);
  return res.json();
}

export const api = {
  courses: () => get<Course[]>('/api/courses'),
  sources: (courseId: number) => get<SourceRow[]>(`/api/courses/${courseId}/sources`),
  source: (id: number) => get<Source>(`/api/sources/${id}`),
  changes: () => get<Change[]>('/api/changes'),
  sync: () => get<SyncStatus>('/api/sync'),
  startSync: () => post<SyncStatus>('/api/sync'),
  events: () => get<CourseEvent[]>('/api/events'),
  event: (id: number) => get<EventDetail>(`/api/events/${id}`),
  updateEvent: (id: number, patch: EventPatch) => post<EventDetail>(`/api/events/${id}`, patch),
  feed: () => get<{ url: string }>('/api/feed'),
  rotateFeed: () => post<{ url: string }>('/api/feed/rotate'),
};

export const KIND_ORDER: Kind[] = ['assignment', 'announcement', 'file', 'page', 'module', 'discussion', 'syllabus', 'calendar_event'];
export const KIND_LABEL: Record<Kind, [one: string, many: string]> = {
  assignment: ['Assignment', 'Assignments'],
  announcement: ['Announcement', 'Announcements'],
  file: ['File', 'Files'],
  page: ['Page', 'Pages'],
  module: ['Module', 'Modules'],
  discussion: ['Discussion', 'Discussions'],
  syllabus: ['Syllabus', 'Syllabus'],
  calendar_event: ['Calendar event', 'Calendar events'],
};
