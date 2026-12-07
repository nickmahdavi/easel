import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';

export const DATA_DIR = resolve(import.meta.dirname, '..', 'data');
export const BLOB_DIR = join(DATA_DIR, 'blobs');

// A "source" is one thing in Canvas that can carry course information: an
// assignment, an announcement, a file, the syllabus page, and so on.
// A "revision" is a snapshot of a source's meaningful content. A new revision
// is written only when the content hash changes, so the revisions of a source
// are its change history.
const SCHEMA = `
CREATE TABLE IF NOT EXISTS courses (
  id          INTEGER PRIMARY KEY,
  code        TEXT NOT NULL,
  name        TEXT NOT NULL,
  term        TEXT,
  enabled     INTEGER NOT NULL,
  raw         TEXT NOT NULL,
  first_seen_at TEXT NOT NULL,
  last_seen_at  TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS sync_runs (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  started_at  TEXT NOT NULL,
  finished_at TEXT,
  stats       TEXT
);

CREATE TABLE IF NOT EXISTS sources (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  key           TEXT NOT NULL UNIQUE,      -- "<kind>:<canvas id>"
  course_id     INTEGER NOT NULL REFERENCES courses(id),
  kind          TEXT NOT NULL,
  canvas_id     TEXT NOT NULL,
  title         TEXT NOT NULL,
  html_url      TEXT,
  state         TEXT,                      -- volatile JSON (submission status etc.), not versioned
  current_revision_id INTEGER,
  first_seen_at TEXT NOT NULL,
  last_seen_at  TEXT NOT NULL,
  last_seen_sync INTEGER NOT NULL,
  deleted_at    TEXT
);
CREATE INDEX IF NOT EXISTS sources_course_kind ON sources(course_id, kind);

CREATE TABLE IF NOT EXISTS revisions (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  source_id   INTEGER NOT NULL REFERENCES sources(id),
  sync_id     INTEGER NOT NULL REFERENCES sync_runs(id),
  hash        TEXT NOT NULL,
  content     TEXT NOT NULL,               -- normalized JSON that was hashed
  blob_sha    TEXT,                        -- for files: sha256 of bytes in data/blobs
  canvas_updated_at TEXT,
  fetched_at  TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS revisions_source ON revisions(source_id);

-- Plain text of a stored file, keyed by the file's hash so identical files convert once.
CREATE TABLE IF NOT EXISTS texts (
  blob_sha     TEXT PRIMARY KEY,
  text         TEXT,                       -- NULL: unsupported type or failed; '': no text found (e.g. a scan)
  method       TEXT NOT NULL,              -- pdf | pptx | docx | xlsx | plain | unsupported | failed
  pages        INTEGER,
  error        TEXT,
  converted_at TEXT NOT NULL
);

-- One row per revision the extractor has dealt with, so it is not asked twice.
CREATE TABLE IF NOT EXISTS extraction_runs (
  revision_id INTEGER NOT NULL REFERENCES revisions(id),
  version     INTEGER NOT NULL,            -- EXTRACTOR_VERSION at the time
  model       TEXT,
  status      TEXT NOT NULL,               -- ok | no_dates (nothing date-like in the text) | reference_document (dates on too many pages)
  error       TEXT,
  ran_at      TEXT NOT NULL,
  PRIMARY KEY (revision_id, version)
);

-- A dated item the model found in one revision. Raw material for events.
CREATE TABLE IF NOT EXISTS extractions (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  revision_id INTEGER NOT NULL REFERENCES revisions(id),
  source_id   INTEGER NOT NULL REFERENCES sources(id),
  title       TEXT NOT NULL,
  type        TEXT NOT NULL,
  date        TEXT NOT NULL,               -- local calendar date YYYY-MM-DD
  time        TEXT,                        -- local HH:MM, NULL = no time stated
  end_time    TEXT,
  quote       TEXT NOT NULL,               -- the text it came from
  confidence  TEXT NOT NULL,               -- high | medium | low
  priority    TEXT NOT NULL,
  changes_earlier_date INTEGER NOT NULL DEFAULT 0,
  note        TEXT
);
CREATE INDEX IF NOT EXISTS extractions_source ON extractions(source_id);

-- One real-world dated thing (an exam, a deadline), merged from one or more statements of it.
CREATE TABLE IF NOT EXISTS events (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,   -- stable; the calendar feed's UID is built from it
  course_id   INTEGER NOT NULL REFERENCES courses(id),
  title       TEXT NOT NULL,
  type        TEXT NOT NULL,
  date        TEXT NOT NULL,               -- local calendar date YYYY-MM-DD
  time        TEXT,                        -- local HH:MM, NULL = all day
  end_time    TEXT,
  confidence  TEXT NOT NULL,               -- canvas | high | medium | low
  priority    TEXT NOT NULL,
  conflict    INTEGER NOT NULL DEFAULT 0,  -- sources disagree about the date
  gone        INTEGER NOT NULL DEFAULT 0,  -- no source states this any more
  created_at  TEXT NOT NULL,
  updated_at  TEXT NOT NULL,
  changed_at  TEXT,                        -- last time the date or time moved after creation
  -- The user's decisions. Reconciliation never writes these.
  user_status TEXT,                        -- confirmed | rejected
  user_title  TEXT,
  user_date   TEXT,
  user_time   TEXT,                        -- '' = explicitly all day
  viewed_at   TEXT
);

-- The statements behind each event. Rebuilt on every reconcile.
CREATE TABLE IF NOT EXISTS event_evidence (
  event_id    INTEGER NOT NULL REFERENCES events(id),
  key         TEXT NOT NULL PRIMARY KEY,   -- stable name of the statement; re-attaches it to the same event
  source_id   INTEGER NOT NULL REFERENCES sources(id),
  extraction_id INTEGER,
  from_canvas INTEGER NOT NULL,
  title       TEXT NOT NULL,
  date        TEXT NOT NULL,
  time        TEXT,
  end_time    TEXT,
  confidence  TEXT NOT NULL,
  quote       TEXT NOT NULL,
  note        TEXT,
  changes_earlier_date INTEGER NOT NULL,
  source_date TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS event_evidence_event ON event_evidence(event_id);

CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);

-- Which sources point at which (e.g. an assignment linking a PDF).
CREATE TABLE IF NOT EXISTS refs (
  from_key TEXT NOT NULL,
  to_key   TEXT NOT NULL,
  PRIMARY KEY (from_key, to_key)
);
`;

export function openDb(): DatabaseSync {
  mkdirSync(BLOB_DIR, { recursive: true });
  const db = new DatabaseSync(join(DATA_DIR, 'easel.db'));
  db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;');
  db.exec(SCHEMA);
  return db;
}
