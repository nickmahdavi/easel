import postgres from 'postgres';

export type Sql = postgres.Sql<{}>;
/** Either the pool or a transaction handle; both run queries the same way. */
export type Db = postgres.Sql<{}> | postgres.TransactionSql<{}>;

// Everything a user ingests is scoped to that user (SRS SE-3: a student sees
// only what their own Canvas token downloaded). Three things are shared,
// because they are keyed by content rather than by owner and reveal nothing:
// file bytes on disk, `texts` (text of a file, by file hash) and
// `extraction_cache` (model output, by hash of the exact prompt).
const SCHEMA = `
CREATE TABLE IF NOT EXISTS users (
  id            serial PRIMARY KEY,
  email         text NOT NULL UNIQUE,
  name          text,
  google_sub    text UNIQUE,               -- Google's stable account id
  is_admin      boolean NOT NULL DEFAULT false,
  -- Secrets are AES-256-GCM encrypted with EASEL_SECRET (SRS SE-1).
  canvas_base_url  text,
  canvas_token_enc text,
  canvas_error     text,                   -- set when Canvas rejects the token
  llm_key_enc      text,                   -- optional personal API key; otherwise the host key is used
  feed_token_enc   text,
  feed_token_hash  text UNIQUE,            -- sha256 of the feed token, for lookup
  created_at    timestamptz NOT NULL DEFAULT now(),
  last_login_at timestamptz
);

CREATE TABLE IF NOT EXISTS sessions (
  token_hash   text PRIMARY KEY,           -- sha256 of the cookie value; the value itself is never stored
  user_id      integer NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at   timestamptz NOT NULL DEFAULT now(),
  last_seen_at timestamptz NOT NULL DEFAULT now(),
  user_agent   text
);
CREATE INDEX IF NOT EXISTS sessions_user ON sessions(user_id);

CREATE TABLE IF NOT EXISTS courses (
  id          serial PRIMARY KEY,
  user_id     integer NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  canvas_id   bigint NOT NULL,
  code        text NOT NULL,
  name        text NOT NULL,
  term        text,
  time_zone   text NOT NULL DEFAULT 'America/New_York',
  enabled     boolean NOT NULL,
  raw         jsonb NOT NULL,
  first_seen_at timestamptz NOT NULL DEFAULT now(),
  last_seen_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (user_id, canvas_id)
);

CREATE TABLE IF NOT EXISTS sync_runs (
  id          serial PRIMARY KEY,
  user_id     integer NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  started_at  timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz,
  stats       jsonb
);

-- A "source" is one thing in Canvas that can carry course information.
CREATE TABLE IF NOT EXISTS sources (
  id            serial PRIMARY KEY,
  user_id       integer NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  course_id     integer NOT NULL REFERENCES courses(id) ON DELETE CASCADE,
  key           text NOT NULL,             -- "<kind>:<canvas id>"
  kind          text NOT NULL,
  canvas_id     text NOT NULL,
  title         text NOT NULL,
  html_url      text,
  state         jsonb,                     -- volatile per-user data (submission status etc.), not versioned
  current_revision_id integer,
  first_seen_at timestamptz NOT NULL DEFAULT now(),
  last_seen_at  timestamptz NOT NULL DEFAULT now(),
  last_seen_sync integer NOT NULL,
  deleted_at    timestamptz,
  UNIQUE (user_id, key)
);
CREATE INDEX IF NOT EXISTS sources_course_kind ON sources(course_id, kind);

-- A snapshot of a source's meaningful content, written only when its hash changes.
CREATE TABLE IF NOT EXISTS revisions (
  id          serial PRIMARY KEY,
  source_id   integer NOT NULL REFERENCES sources(id) ON DELETE CASCADE,
  sync_id     integer NOT NULL,
  hash        text NOT NULL,
  content     jsonb NOT NULL,              -- the normalized content that was hashed
  blob_sha    text,                        -- for files: sha256 of the bytes in data/blobs
  canvas_updated_at timestamptz,
  fetched_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS revisions_source ON revisions(source_id);
CREATE INDEX IF NOT EXISTS revisions_blob ON revisions(blob_sha);

-- Which sources point at which (e.g. an assignment linking a PDF).
CREATE TABLE IF NOT EXISTS refs (
  user_id  integer NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  from_key text NOT NULL,
  to_key   text NOT NULL,
  PRIMARY KEY (user_id, from_key, to_key)
);

-- Shared: plain text of a stored file, keyed by the file's hash.
CREATE TABLE IF NOT EXISTS texts (
  blob_sha     text PRIMARY KEY,
  text         text,                       -- NULL: unsupported or failed; '': no text found (e.g. a scan)
  method       text NOT NULL,              -- pdf | pptx | docx | xlsx | plain | unsupported | failed
  pages        integer,
  error        text,
  converted_at timestamptz NOT NULL DEFAULT now()
);

-- Shared: what the model returned for one exact prompt. Two students in the
-- same course send identical prompts, so the second costs nothing.
CREATE TABLE IF NOT EXISTS extraction_cache (
  prompt_hash text NOT NULL,
  version     integer NOT NULL,
  model       text NOT NULL,
  items       jsonb NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (prompt_hash, version)
);

-- One row per revision the extractor has dealt with.
CREATE TABLE IF NOT EXISTS extraction_runs (
  revision_id integer NOT NULL REFERENCES revisions(id) ON DELETE CASCADE,
  version     integer NOT NULL,
  status      text NOT NULL,               -- ok | no_dates | reference_document | pending (a read failed; tried again later) | failed (given up)
  model       text,
  ran_at      timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (revision_id, version)
);

-- A dated item the model found in one revision. Raw material for events.
CREATE TABLE IF NOT EXISTS extractions (
  id          serial PRIMARY KEY,
  revision_id integer NOT NULL REFERENCES revisions(id) ON DELETE CASCADE,
  source_id   integer NOT NULL REFERENCES sources(id) ON DELETE CASCADE,
  title       text NOT NULL,
  type        text NOT NULL,
  date        date NOT NULL,               -- local calendar date
  time        text,                        -- local HH:MM, NULL = no time stated
  end_time    text,
  quote       text NOT NULL,
  confidence  text NOT NULL,               -- high | medium | low
  priority    text NOT NULL,
  changes_earlier_date boolean NOT NULL DEFAULT false,
  note        text
);
CREATE INDEX IF NOT EXISTS extractions_source ON extractions(source_id);

-- One real-world dated thing, merged from one or more statements of it.
CREATE TABLE IF NOT EXISTS events (
  id          serial PRIMARY KEY,          -- stable; the calendar feed's UID is built from it
  user_id     integer NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  course_id   integer NOT NULL REFERENCES courses(id) ON DELETE CASCADE,
  title       text NOT NULL,
  type        text NOT NULL,
  date        date NOT NULL,
  time        text,                        -- local HH:MM, NULL = all day
  end_time    text,
  confidence  text NOT NULL,               -- canvas | high | medium | low
  priority    text NOT NULL,
  conflict    boolean NOT NULL DEFAULT false,
  gone        boolean NOT NULL DEFAULT false,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  changed_at  timestamptz,                 -- last time the date or time moved after creation
  -- The user's decisions. Reconciliation never writes these.
  user_status text,                        -- confirmed | rejected
  user_title  text,
  user_date   date,
  user_time   text,                        -- '' = explicitly all day
  viewed_at   timestamptz
);
CREATE INDEX IF NOT EXISTS events_user ON events(user_id);

-- The statements behind each event. Rebuilt on every reconcile.
CREATE TABLE IF NOT EXISTS event_evidence (
  event_id    integer NOT NULL REFERENCES events(id) ON DELETE CASCADE,
  key         text NOT NULL,               -- stable name of the statement; re-attaches it to the same event
  source_id   integer NOT NULL REFERENCES sources(id) ON DELETE CASCADE,
  extraction_id integer,
  from_canvas boolean NOT NULL,
  title       text NOT NULL,
  date        date NOT NULL,
  time        text,
  end_time    text,
  confidence  text NOT NULL,
  quote       text NOT NULL,
  note        text,
  changes_earlier_date boolean NOT NULL,
  source_date timestamptz NOT NULL,
  PRIMARY KEY (event_id, key)
);

-- Every statement key that has ever been attached to an event. Unlike event_evidence it is
-- never emptied, so an event keeps its identity (and the user's decisions) when its evidence
-- disappears for a while or comes back with a different date.
CREATE TABLE IF NOT EXISTS event_keys (
  key      text PRIMARY KEY,               -- contains the source id, so it is unique across users
  event_id integer NOT NULL REFERENCES events(id) ON DELETE CASCADE
);
INSERT INTO event_keys (key, event_id) SELECT key, event_id FROM event_evidence ON CONFLICT DO NOTHING;

-- Added after the first multi-user schema; ALTERs keep existing databases in step.
ALTER TABLE extraction_runs ADD COLUMN IF NOT EXISTS error text;            -- why the last attempt failed (status = pending or failed)
ALTER TABLE extraction_runs ADD COLUMN IF NOT EXISTS attempts integer NOT NULL DEFAULT 0; -- failed reads so far; at extract.ts MAX_ATTEMPTS the status becomes failed
ALTER TABLE extraction_runs ADD COLUMN IF NOT EXISTS prompt_hashes text[];  -- the cache rows this revision's answer came from
ALTER TABLE extraction_cache ADD COLUMN IF NOT EXISTS input_tokens integer;
ALTER TABLE extraction_cache ADD COLUMN IF NOT EXISTS output_tokens integer;
ALTER TABLE extraction_cache ADD COLUMN IF NOT EXISTS user_id integer;      -- whose sync paid for it (not a foreign key: kept when the account goes, if others still use the row)
ALTER TABLE extraction_cache ADD COLUMN IF NOT EXISTS own_key boolean;      -- paid with the user's own API key rather than the host's
ALTER TABLE events ADD COLUMN IF NOT EXISTS canvas_dated boolean NOT NULL DEFAULT false; -- the shown date is the one set in Canvas
ALTER TABLE users ADD COLUMN IF NOT EXISTS last_scheduled_sync_attempt_at timestamptz;
ALTER TABLE users ADD COLUMN IF NOT EXISTS intro_seen text[] NOT NULL DEFAULT '{}';     -- screens whose first-use walkthrough this account has finished or skipped

-- An event as shown to the user: their edits applied over what the sources say.
-- Events Easel is unsure about stay off the calendar until confirmed: low confidence, or
-- sources that disagree. The exception is a date set in Canvas: it stays on even when another
-- source disagrees (with a note), because a deadline vanishing from the calendar is worse.
-- Rejected and vanished events are left out.
-- Events of a course the student has switched off are not in the view at all, so they leave the
-- Dates screen and the feed the moment the course is switched off and return when it is switched
-- back on (SRS Ingest.Course.Select); nothing is deleted (Ingest.Course.Retain).
CREATE OR REPLACE VIEW event_view AS
  SELECT e.id, e.user_id, e.course_id, c.code AS course_code, c.name AS course_name, c.time_zone,
         coalesce(e.user_title, e.title) AS title, e.type,
         coalesce(e.user_date, e.date) AS date,
         CASE WHEN e.user_time IS NOT NULL THEN nullif(e.user_time, '') ELSE e.time END AS time,
         CASE WHEN e.user_time IS NOT NULL OR e.user_date IS NOT NULL THEN NULL ELSE e.end_time END AS end_time,
         e.confidence, e.priority, e.conflict, e.gone, e.user_status,
         (e.user_title IS NOT NULL OR e.user_date IS NOT NULL OR e.user_time IS NOT NULL) AS edited,
         e.title AS source_title, e.date AS source_date, e.time AS source_time,
         e.created_at, e.updated_at, e.changed_at, e.viewed_at,
         (e.user_status IS NULL AND NOT e.gone AND (e.confidence = 'low' OR e.conflict)) AS needs_review,
         -- user_status is NULL until the user decides, so it is compared with IS NOT DISTINCT FROM to get true/false, never NULL
         (e.user_status IS DISTINCT FROM 'rejected' AND (NOT e.gone OR e.user_status IS NOT DISTINCT FROM 'confirmed')
           AND ((e.confidence <> 'low' AND (NOT e.conflict OR e.canvas_dated)) OR e.user_status IS NOT DISTINCT FROM 'confirmed')) AS on_calendar,
         e.canvas_dated
  FROM events e JOIN courses c ON c.id = e.course_id AND c.enabled;
`;

export function connect(url = process.env.DATABASE_URL ?? 'postgres://easel:easel@localhost:5433/easel'): Sql {
  return postgres(url, {
    onnotice: () => {},
    // Timestamps come back as ISO strings and dates as YYYY-MM-DD, which is what the rest of the code compares and sends.
    types: {
      timestamptz: { to: 1184, from: [1184, 1114], serialize: (v: string | Date) => (v instanceof Date ? v.toISOString() : v), parse: (v: string) => new Date(v).toISOString() },
      date: { to: 1082, from: [1082], serialize: (v: string) => v, parse: (v: string) => v },
    },
  }) as unknown as Sql;
}

export async function migrate(sql: Sql) {
  await sql.unsafe(SCHEMA);
}
