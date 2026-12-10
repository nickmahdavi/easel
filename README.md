# Easel

Easel reads a student's Canvas courses and collects every dated item in them:
the due dates an instructor set in Canvas, and the ones that appear only in a
syllabus, an announcement or an uploaded file. Where sources disagree about
the same event it picks a date or asks the student, then publishes the result
as a calendar feed for Apple Calendar, Google Calendar or Outlook.

easel.nickm.sh

Course project for CSDS 393/493, Fall 2026.

## Running it

You need Node.js 24 or later and Docker (for PostgreSQL 18).

```sh
git clone https://github.com/nickmahdavi/easel.git
cd easel
cp .env.example .env
npm install
npm run dev
```

Before `npm run dev`, set two things in `.env`:

- `EASEL_SECRET`, 32 characters or more (`openssl rand -hex 32`). The server
  will not start without it.
- `EASEL_DEV_LOGIN=1`, which lets you sign in as any `case.edu` address with
  no password. For real sign-in, set `GOOGLE_CLIENT_ID` and
  `GOOGLE_CLIENT_SECRET` instead, with `<EASEL_URL>/auth/google/callback` as
  the OAuth client's redirect address.

`npm run dev` starts PostgreSQL in Docker, the server on port 4317 and the web
client on http://localhost:5173. Open that, sign in, and paste a Canvas access
token into Settings (in Canvas: Account, Settings, New Access Token).

Out of the box Easel picks up only the dates Canvas itself holds. To have it
read syllabuses, announcements and files as well, set `ANTHROPIC_API_KEY` and
`EASEL_AUTO_EXTRACT=1`. That spends API credits.

To run everything in containers instead, use `docker compose up` and open
http://localhost:4317. The image runs with `NODE_ENV=production`, which
ignores `EASEL_DEV_LOGIN`, so this route needs the Google credentials.

## Tests

```sh
npm run db             # the tests need PostgreSQL running
npm test               # 97 server tests, about a minute
npm run test:browser   # 60 tests in Google Chrome, about eight minutes
npm run coverage       # npm test with coverage of src/, report in coverage/
npm run typecheck
```

The tests run against a stand-in Canvas (`tests/mock-canvas.ts`), the database
`easel_test` and the folder `data-test`, never the real ones. Of the 97, 90
pass, 4 are skipped (they need the paid model, or a file the stand-in cannot
add) and 3 are placeholders for features not built. `EASEL_TEST_PAID=1` runs
the model tests for a few cents. The browser tests cover accessibility (axe),
keyboard use and layout, and need Chrome installed.

## Other commands

`npm run build` builds the web client into `web/dist`, and `npm start` runs
the server alone, serving that build on port 4317.

`npm run cli -- <command>` is for the operator: `add-user <email>`,
`rename-user <old> <new>`, `make-admin <email>`, `status`, and the pipeline
stages one at a time (`sync`, `convert`, `extract`, `reconcile`). Add
`--user <email>` when the database has more than one account.

## Demo

`npm run demo` is what I use to present the project. It serves a recording of
real courses in place of Canvas, so I can play the instructor and change
things. It is not a way to try Easel from a fresh clone: the recording is made
from a local Easel database that has already imported an account, and it holds
course material, so it lives in `data/demo/` and is not in the repository.

```sh
npm run demo                 # http://localhost:4327, own database (easel_demo)
npm run demo -- --fresh      # start from an empty demo database
npm run demo -- --verify     # fresh import, compare every date with the real database, stop
```

Sign in with any `case.edu` address and paste the token the command prints
into Settings. Then, from another terminal:

```sh
node demo/teacher.ts courses
node demo/teacher.ts announce 393 "Demo moved" "The final demo has moved to December 16, 2026 at 2:00 PM."
node demo/teacher.ts due 393 "part of an assignment name" 2026-12-18 17:00
node demo/teacher.ts revoke          # Canvas stops accepting the token; restore undoes it
```

Press "Check Canvas now" in Easel to see the change arrive. A new announcement
is read by the model, so that one needs `ANTHROPIC_API_KEY`.

## How it works

A check of Canvas for one account runs these stages in order
(`src/pipeline.ts`). Each reads only what the earlier ones stored.

1. **Ingest** (`src/sync.ts`, `src/canvas.ts`): list everything the student
   can read in each followed course, follow links to files and pages that
   cannot be listed, and store a new revision only when the content changed.
2. **Convert** (`src/convert.ts`): turn PDF, Word, PowerPoint, Excel and
   plain-text files into text.
3. **Extract** (`src/extract.ts`): send text that could contain a date to the
   model, which returns dated items, each with the sentence it came from and a
   confidence. Answers are cached by the exact text sent, so nothing is read
   twice.
4. **Reconcile** (`src/reconcile.ts`): group statements about the same event,
   choose the date to show, and flag the ones a person must settle. An event
   keeps its identity when its date moves.
5. **Review** (`src/server.ts`, `web/`): the student confirms, rejects or
   corrects. Those decisions survive later checks.
6. **Publish** (`src/ical.ts`): the calendar feed, one stable entry per event.

`src/server.ts` also holds the HTTP routes and the scheduler, `src/auth.ts`
sign-in and sessions, `src/secrets.ts` encryption, and `src/db.ts` the schema.
The web client in `web/` is React, built with Vite. The server runs TypeScript
directly under Node, with no compile step.

## Deployment

- Run one application container. The progress of a check is held in the
  server's memory, so two would disagree about it.
- Set `EASEL_URL` to the public `https` address, terminate TLS in front of the
  container, and register `<EASEL_URL>/auth/google/callback` with the Google
  OAuth client.
- Keep `EASEL_SECRET` unchanged. Without it the stored Canvas tokens cannot be
  read.
- Mount a volume at `/app/data/blobs` for downloaded files, as the compose
  file does.
- If you set `ANTHROPIC_API_KEY`, consider `EASEL_HOST_DAILY_TOKENS` too.

## Known bugs and omissions

Open defects are in the issue tracker on GitHub. The status at submission,
including the requirements left out of this release, is in "Status of known
bugs and omissions", submitted with the project.

## Environment variables

`npm run dev`, `npm start` and `npm run cli` read these from `.env`.

| Variable | Default | Purpose |
|---|---|---|
| `EASEL_SECRET` | required | Encrypts stored Canvas tokens, API keys and calendar-link tokens. At least 32 characters. Changing it makes them unreadable |
| `DATABASE_URL` | `postgres://easel:easel@localhost:5433/easel` | PostgreSQL. The compose file sets its own for the `app` container |
| `EASEL_URL` | `http://localhost:<PORT>` | Public address, used in the Google redirect and in calendar links. If `https`, session cookies are `Secure` |
| `HOST`, `PORT` | `127.0.0.1`, `4317` | Where the server listens. The compose file sets `HOST=0.0.0.0` |
| `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` | none | Google OAuth client for sign-in |
| `EASEL_ALLOWED_DOMAIN` | `case.edu` | Only accounts in this domain may sign in |
| `EASEL_ADMIN_EMAILS` | none | Comma-separated administrator addresses |
| `EASEL_DEV_LOGIN` | off | `1`: sign in as any address in the allowed domain, no password. Ignored when `NODE_ENV=production` |
| `CANVAS_BASE_URL` | `https://canvas.case.edu` | The Canvas that Easel reads |
| `CANVAS_TOKEN` | none | Only for `npm run cli -- add-user` and `src/import-sqlite.ts`: a token to store for the new account |
| `ANTHROPIC_API_KEY` | none | The host's model key, used for students who have not added their own |
| `EASEL_MODEL` | `claude-opus-5-5` | Model that reads documents |
| `EASEL_AUTO_EXTRACT` | off | `1`: each check sends new and changed documents to the model. Off: only cached answers are applied |
| `EASEL_HOST_DAILY_TOKENS` | no limit | Input plus output tokens per UTC day that all accounts together may charge to the host's key. At the limit, documents wait until the next day. Students with their own key are unaffected |
| `EASEL_SYNC_MINUTES` | `45` | Minutes after a check began before the account is checked again. `0`: no scheduled checks |
| `EASEL_DATA_DIR` | `data` | Where downloaded files are kept |
| `NODE_ENV` | unset | The Docker image sets `production` |

For the tests: `EASEL_TEST_PAID=1` (above); `EASEL_BROWSER_NO_BUILD=1` makes
the browser tests reuse the existing `web/dist`; `MOCK_CANVAS_PORT` (4400) and
`MOCK_CANVAS_TODAY` apply when `tests/mock-canvas.ts` is run on its own.

For the demo: `DEMO_PORT` (4327), `REPLAY_PORT` (4410), and for running
`demo/replay-canvas.ts` on its own, `REPLAY_HOST`, `REPLAY_URL` and
`REPLAY_SNAPSHOT` (`data/demo/snapshot.json`).
