export type Kind = 'assignment' | 'announcement' | 'file' | 'page' | 'module' | 'discussion' | 'syllabus' | 'calendar_event';

export type Course = { id: number; code: string; name: string; term: string | null; enabled: boolean; counts: Partial<Record<Kind, number>> };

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
  extraction_pending: boolean | null;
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
  extraction_pending: boolean;
  /** Easel has given up reading this version; it is read again only if the document changes. */
  extraction_failed?: boolean;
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
  priority: 'high' | 'medium' | 'low';
  conflict: boolean;
  canvas_dated: boolean; // the shown date is the one set in Canvas
  gone: boolean;
  user_status: 'confirmed' | 'rejected' | null;
  edited: boolean;
  source_title: string;
  source_date: string;
  source_time: string | null;
  changed_at: string | null; // when the date or time last moved
  source_edited_at: string | null; // when a source behind it was last edited in Canvas
  viewed_at: string | null;
  needs_review: boolean;
  on_calendar: boolean;
  sources: number;
  submission: { submitted: boolean; graded: boolean; late: boolean; missing: boolean } | null;
};
export type Evidence = {
  from_canvas: boolean;
  title: string;
  date: string;
  time: string | null;
  confidence: string;
  quote: string;
  note: string | null;
  changes_earlier_date: boolean;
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

export type AuthConfig = { google: boolean; dev: boolean; domain: string };
export type Me = { email: string; name: string | null; is_admin: boolean; canvas_host: string; canvas_connected: boolean; canvas_error: string | null; has_llm_key: boolean; sessions: number; intro_seen: string[] };
export type AdminOverview = {
  model_calls: number;
  host_input_tokens: number;
  host_output_tokens: number;
  /** Daily limit on tokens charged to the host's key (EASEL_HOST_DAILY_TOKENS); null when there is none. */
  host_daily_limit?: number | null;
  host_tokens_today?: number;
  users: { email: string; canvas_connected: boolean; canvas_error: string | null; own_llm_key: boolean; sources: number; events: number; extraction_failures: number; input_tokens: number; output_tokens: number; last_sync: string | null }[];
};

/** Thrown when the server says nobody is signed in; the app shows the sign-in screen. */
export class SignedOut extends Error {}
/** Thrown when the request never reached Easel (no connection, or the server is not running). */
export class Unreachable extends Error {}

// The app registers here to be told when any request finds the session gone, so that
// every screen returns to sign-in the same way and no caller has to handle it.
let signedOutListener: (() => void) | null = null;
export function onSignedOut(fn: () => void) {
  signedOutListener = fn;
  return () => {
    if (signedOutListener === fn) signedOutListener = null;
  };
}

/** What to tell the student about a failed request; null when the app is already returning them to sign-in. */
export const errorText = (e: unknown): string | null => (e instanceof SignedOut ? null : e instanceof Error ? e.message : String(e));

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  let res: Response;
  try {
    res = await fetch(path, init);
  } catch {
    throw new Unreachable('Easel can\u2019t be reached. Check your connection and try again');
  }
  // Under /auth/ a 401 is the answer to a sign-in attempt, not a lost session.
  if (res.status === 401 && !path.startsWith('/auth/')) {
    signedOutListener?.();
    throw new SignedOut('Sign in to continue');
  }
  if (!res.ok) throw new Error((await res.json().catch(() => null))?.error ?? `Easel had a problem (${res.status})`);
  return res.json();
}
const get = <T,>(path: string) => request<T>(path);
const post = <T,>(path: string, body?: unknown) =>
  request<T>(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });

export const api = {
  authConfig: () => get<AuthConfig>('/auth/config'),
  devLogin: (email: string) => post<{ ok: true }>('/auth/dev', { email }),
  logout: (everywhere: boolean) => post<{ ok: true }>(everywhere ? '/auth/logout-all' : '/auth/logout'),
  me: () => get<Me>('/api/me'),
  introSeen: (screen: string) => post<Me>('/api/intro', { screen }),
  deleteAccount: () => post<{ ok: true }>('/api/account/delete'),
  connectCanvas: (token: string) => post<Me>('/api/canvas', { token }),
  removeCanvas: () => post<Me>('/api/canvas/remove'),
  setLlmKey: (key: string) => post<Me>('/api/llm-key', { key }),
  removeLlmKey: () => post<Me>('/api/llm-key/remove'),
  setCourseEnabled: (id: number, enabled: boolean) => post<Course[]>(`/api/courses/${id}`, { enabled }),
  admin: () => get<AdminOverview>('/api/admin'),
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
