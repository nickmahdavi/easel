# Easel

Easel reads a student's Canvas courses and finds every dated item in them: the
due dates an instructor set in Canvas, and the ones written only in a syllabus,
an announcement or an uploaded file. It reconciles what the different sources
say about the same event, asks the student to settle the ones it is unsure of,
and publishes the result as a calendar the student can subscribe to from Apple
Calendar, Google Calendar or Outlook. It is the project for CSDS 393/493,
Fall 2026.

## Requirements

- Node.js 24 or later (the server runs TypeScript directly; there is no
  compile step for it)
- Docker, for PostgreSQL 18 (or for running the whole application)
- Google Chrome, only for the browser tests

## Quick start

```sh
git clone https://github.com/nickmahdavi/easel.git
cd easel
cp .env.example .env        # then fill it in, see below
npm install
npm run dev                 # starts PostgreSQL in Docker, the server and the web client
```

Open http://localhost:5173.

What to fill in `.env`:

1. `EASEL_SECRET`: any random string of 32 characters or more
   (`openssl rand -hex 32`). The server refuses to start without it.
2. A way to sign in, one of:
   - `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET` of a Google OAuth client
     whose redirect address is `<EASEL_URL>/auth/google/callback`; or
   - `EASEL_DEV_LOGIN=1`, which lets any address in the allowed domain sign in
     with no password. For local work only.
3. `ANTHROPIC_API_KEY` and `EASEL_AUTO_EXTRACT=1` if Easel should read new
   documents with the model during each check. Without them a check applies
   answers already cached and leaves new documents unread.

To run everything in Docker instead (the server serves the built web client
on port 4317):

```sh
cp .env.example .env        # fill in as above
docker compose up
```

To try Easel without a Canvas account, see "Demo" below.

## Configuration

Every setting is an environment variable. `npm run dev`, `npm start` and the
`npm run cli` commands read them from `.env`.

| Variable | Default | Purpose |
|---|---|---|
| `EASEL_SECRET` | none, required | Key for encrypting stored Canvas tokens, API keys and calendar-link tokens. At least 32 characters. Changing it makes stored secrets unreadable |
| `DATABASE_URL` | `postgres://easel:easel@localhost:5433/easel` | PostgreSQL connection. The compose file sets it for the `app` container |
| `EASEL_URL` | `http://localhost:<PORT>` | Public address of the site. Used for the Google redirect address and for calendar links. When it is `https`, session cookies are marked `Secure` |
| `HOST` | `127.0.0.1` | Address the server listens on. `0.0.0.0` inside a container |
| `PORT` | `4317` | Port the server listens on |
| `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` | none | Google OAuth client for sign-in |
| `EASEL_ALLOWED_DOMAIN` | `case.edu` | Only Google accounts in this domain may sign in |
| `EASEL_ADMIN_EMAILS` | none | Comma-separated addresses that are administrators |
| `EASEL_DEV_LOGIN` | off | `1` allows sign-in as any address in the allowed domain with no password. Ignored when `NODE_ENV=production` |
| `CANVAS_BASE_URL` | `https://canvas.case.edu` | The Canvas that Easel reads |
| `CANVAS_TOKEN` | none | Used only by `npm run cli add-user` and the one-time importer, to store a token for an account created from the command line |
| `ANTHROPIC_API_KEY` | none | The host's key for the model. Used for every student who has not added a key of their own |
| `EASEL_MODEL` | `claude-opus-5-5` | Model used to read documents |
| `EASEL_AUTO_EXTRACT` | off | `1` lets each check of Canvas send new and changed documents to the model |
| `EASEL_HOST_DAILY_TOKENS` | no limit | Most tokens per day that may be charged to the host's key. When reached, documents wait until the next day |
| `EASEL_SYNC_MINUTES` | `45` | An account is checked again this long after its last check began. `0` switches scheduled checks off |
| `EASEL_DATA_DIR` | `data` | Where downloaded files are kept |
| `NODE_ENV` | unset | The Docker image sets `production` |

Used only by the tests and the demo:

| Variable | Default | Purpose |
|---|---|---|
| `EASEL_TEST_PAID` | off | `1` runs the tests that read the fixture course with the real model. Costs a few cents |
| `EASEL_BROWSER_NO_BUILD` | off | `1` makes the browser tests reuse the existing `web/dist` |
| `MOCK_CANVAS_PORT`, `MOCK_CANVAS_TODAY` | `4400`, today | Port and "today" of the test stand-in for Canvas when run on its own |
| `DEMO_PORT` | `4327` | Port of the demo's Easel server |
| `REPLAY_PORT`, `REPLAY_HOST`, `REPLAY_URL`, `REPLAY_SNAPSHOT` | `4410`, `127.0.0.1`, `http://localhost:4410`, `data/demo/snapshot.json` | Where the demo's replay Canvas listens, the address Easel reaches it at, and the snapshot it serves |

## Commands

| Command | What it does |
|---|---|
| `npm run dev` | PostgreSQL in Docker, the server on 4317 (restarting on change) and the web client on 5173 |
| `npm run build` | Builds the web client into `web/dist` |
| `npm start` | Runs the server, which serves `web/dist` |
| `npm run typecheck` | Type-checks the server, tests, demo and web client |
| `npm test` | 90 tests of the server against a stand-in Canvas and a separate test database, about one minute |
| `npm run test:browser` | 52 tests in Chrome: accessibility scans, keyboard use, layout, on-screen steps. About eight minutes |
| `npm run coverage` | `npm test` with line, branch and function coverage of `src/`, including the server process the tests start. A report is written to `coverage/` |
| `npm run cli -- <command>` | Operator commands: `add-user <email>`, `rename-user <old> <new>`, `make-admin <email>`, `sync`, `convert`, `extract`, `reconcile`, `status`. `--user <email>` chooses the account |
| `npm run demo` | The demo described below |

The tests use the database `easel_test` and the folder `data-test`, never the
real ones. They need PostgreSQL running (`npm run db`).

## Demo

`npm run demo` starts a self-contained Easel on http://localhost:4327 that
reads from a replay of real courses instead of Canvas, with its own database
(`easel_demo`) and file store. It needs a snapshot, which
`node demo/snapshot.ts` writes from an existing Easel database into
`data/demo/` (not in the repository, because it holds course material).

```sh
npm run demo                 # keep the demo database as it is
npm run demo -- --fresh      # start from an empty demo database
npm run demo -- --verify     # fresh import, compare every date with the real database, stop
```

Sign in with any address in the allowed domain and paste the token the command
prints into Settings. While it runs, play the teacher from another terminal,
then press "Check Canvas now" in Easel:

```sh
node demo/teacher.ts courses
node demo/teacher.ts announce 393 "Demo moved" "The final demo has moved to December 16, 2026 at 2:00 PM."
node demo/teacher.ts due 393 "part of an assignment name" 2026-12-18 17:00
node demo/teacher.ts revoke          # Canvas stops accepting the token; restore undoes it
```

A new announcement is read by the model, so that step needs
`ANTHROPIC_API_KEY` in the environment.

## How it works

One check of Canvas for one student runs six stages. Each reads only what the
earlier ones stored.

1. **Ingest** (`sync.ts`): list everything the student can read in each
   followed course, follow links to files and pages that cannot be listed,
   and store a new revision of an item only when its content changed.
2. **Convert** (`convert.ts`): turn PDF, Word, PowerPoint, Excel and plain-text
   files into text.
3. **Extract** (`extract.ts`): send text that could contain a date to the
   model, which returns dated items with the sentence each came from and a
   confidence. Answers are cached by the exact text sent, so nothing is read
   twice.
4. **Reconcile** (`reconcile.ts`): group statements about the same event,
   decide which date to show, and mark the ones a person must settle. An event
   keeps its identity when its date moves.
5. **Review** (`server.ts`, web client): the student confirms, rejects or
   corrects; their decisions survive later checks.
6. **Publish** (`ical.ts`): the calendar feed, one stable entry per event.

## Repository layout

| Path | Contents |
|---|---|
| `src/server.ts` | HTTP routes, access control, the scheduler, the review actions |
| `src/pipeline.ts` | Runs the stages in order for one account |
| `src/sync.ts` | Stage 1, ingestion from Canvas |
| `src/canvas.ts` | Canvas REST client: authentication, paging, retries |
| `src/convert.ts` | Stage 2, document conversion |
| `src/extract.ts` | Stage 3, date extraction with the model, and its cache |
| `src/reconcile.ts` | Stage 4, reconciliation |
| `src/ical.ts` | Stage 6, the iCalendar feed |
| `src/auth.ts` | Accounts, Google sign-in, sessions |
| `src/secrets.ts` | Encryption, hashing, random tokens |
| `src/files.ts` | The file store, by content hash |
| `src/time.ts` | Local time, UTC, validity of dates and times |
| `src/db.ts` | Database connection, schema, the event view |
| `src/cli.ts` | Operator commands |
| `src/import-sqlite.ts` | One-time import from the first prototype's database |
| `web/` | The web client (React, built by Vite) |
| `tests/` | Server-level tests, the stand-in Canvas (`mock-canvas.ts`), helpers |
| `tests/browser/` | Browser tests (Chrome through playwright-core, axe-core) |
| `demo/` | The replay Canvas, the snapshot writer, the teacher command, the launcher |
| `Dockerfile`, `docker-compose.yml` | The application image; PostgreSQL and the application together |

## Deployment

- Run **one** application container. The progress of a check is held in the
  server's memory, so two containers would disagree about it.
- Set `EASEL_URL` to the public `https` address and terminate TLS in front of
  the container. Register `<EASEL_URL>/auth/google/callback` with the Google
  OAuth client.
- Set `EASEL_AUTO_EXTRACT=1` and `ANTHROPIC_API_KEY`, and consider
  `EASEL_HOST_DAILY_TOKENS`.
- Never set `EASEL_DEV_LOGIN` on a hosted deployment. The Docker image sets
  `NODE_ENV=production`, under which it is ignored in any case.
- Keep `EASEL_SECRET` safe and unchanged; without it the stored Canvas tokens
  cannot be read.
- Mount a volume at `/app/data/blobs` for downloaded files, as the compose
  file does.

## Known bugs and omissions

Open defects are in the repository's issue tracker on GitHub. The status at
submission, including the requirements not in this release, is in the
document "Status of known bugs and omissions" submitted with the project.
