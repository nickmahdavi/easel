import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Settings, SignIn } from './Account.tsx';
import { announce, detailClosed, focusOn, onAnnounce } from './announce.ts';
import { api, errorText, KIND_LABEL, KIND_ORDER, onSignedOut, SignedOut, Unreachable, type Change, type Course, type CourseEvent, type Kind, type Me, type SourceRow, type SyncStatus } from './api.ts';
import { DatesPane, ReviewPane } from './Dates.tsx';
import { Detail } from './Detail.tsx';
import { EventDetail } from './EventDetail.tsx';
import { Help, helpHref, Intro, type Screen } from './Help.tsx';
import { fileTypeLabel, fmtAgo, fmtDate, fmtDay, fmtSize } from './util.ts';

// One pigment per course, used everywhere that course appears.
const PIGMENTS = ['#1f4fbf', '#17795b', '#b4233c', '#a8730a', '#6a3fa3', '#0f7c8f'];

// `sourceId` is the selected item: an event in the dates and review views, a Canvas item elsewhere.
type Route = { view: 'dates' | 'review' | 'changes' | 'course' | 'settings' | 'signin' | 'help'; message?: string; section?: string; courseId: number | null; sourceId: number | null };

function readRoute(): Route {
  const [, view, a, b] = location.hash.split('/');
  if (view === 'course') return { view: 'course', courseId: Number(a) || null, sourceId: Number(b) || null };
  if (view === 'settings') return { view, courseId: null, sourceId: null };
  if (view === 'help') return { view, courseId: null, sourceId: null, section: a };
  if (view === 'signin') return { view, courseId: null, sourceId: null, message: a ? decodeURIComponent(a) : undefined };
  if (view === 'changes' || view === 'review') return { view, courseId: null, sourceId: Number(a) || null };
  return { view: 'dates', courseId: null, sourceId: Number(a) || null };
}
const href = (r: Partial<Route> & { view: Route['view'] }) =>
  r.view === 'course' ? `#/course/${r.courseId}${r.sourceId ? `/${r.sourceId}` : ''}` : `#/${r.view}${r.sourceId ? `/${r.sourceId}` : ''}`;

/** "Compiler Design (100/9103)" → "Compiler Design" */
const courseTitle = (c: Course) => c.name.replace(/\s*\(\d+\/\d+\)\s*$/, '');

export function App() {
  const [route, setRoute] = useState(readRoute);
  const [courses, setCourses] = useState<Course[] | null>(null);
  const [changes, setChanges] = useState<Change[]>([]);
  const [events, setEvents] = useState<CourseEvent[]>([]);
  const [status, setStatus] = useState<SyncStatus | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [version, setVersion] = useState(0); // bumps after a sync so panes reload
  const [me, setMe] = useState<Me | null>(null);
  const [spoken, setSpoken] = useState('');
  useEffect(() => onAnnounce((m) => setSpoken((prev) => (prev === m ? m + '\u00a0' : m))), []); // a repeat still has to change the text to be read again
  const [signedOut, setSignedOut] = useState(false);
  const [lostSession, setLostSession] = useState(false); // signed out while using Easel, as opposed to never signed in
  const [unreachable, setUnreachable] = useState(false);
  const [syncProblem, setSyncProblem] = useState<string | null>(null);
  const wasSignedIn = useRef(false);
  // Any request that finds the session gone brings the app back to sign-in, whichever screen made it.
  useEffect(() => onSignedOut(() => (setSignedOut(true), setLostSession(wasSignedIn.current))), []);

  useEffect(() => {
    const on = () => setRoute(readRoute());
    addEventListener('hashchange', on);
    return () => removeEventListener('hashchange', on);
  }, []);

  useEffect(() => {
    Promise.all([api.courses(), api.changes(), api.sync(), api.events(), api.me()])
      .then(([c, ch, s, ev, m]) => ((wasSignedIn.current = true), setCourses(c), setChanges(ch), setStatus(s), setEvents(ev), setMe(m), setError(null)))
      .catch((e: Error) => (e instanceof SignedOut ? setSignedOut(true) : (setError(e.message), setUnreachable(e instanceof Unreachable))));
  }, [version]);

  // While a sync runs, poll; when it ends, reload everything.
  useEffect(() => {
    if (!status?.running) return;
    const t = setInterval(async () => {
      try {
        const s = await api.sync();
        setStatus(s);
        if (!s.running) setVersion((v) => v + 1);
      } catch (e) {
        // Stop asking; the check itself carries on at the server.
        clearInterval(t);
        setStatus((s) => s && { ...s, running: false });
        if (errorText(e)) setSyncProblem('Easel lost touch with the check. Reload the page to see how it went.');
      }
    }, 2000);
    return () => clearInterval(t);
  }, [status?.running]);

  const pigment = useMemo(() => {
    const map = new Map<number, string>();
    (courses ?? []).filter((c) => c.enabled).forEach((c, i) => map.set(c.id, PIGMENTS[i % PIGMENTS.length]));
    return (id: number) => map.get(id) ?? '#5b6470';
  }, [courses]);

  const reloadEvents = useCallback(() => api.events().then(setEvents, () => {}), []);
  const startSync = () => {
    setSyncProblem(null);
    api.startSync().then(setStatus, (e) => {
      const text = errorText(e);
      if (text) (setSyncProblem(`Easel couldn't start the check: ${text}.`), announce(`Easel couldn't start the check: ${text}.`));
    });
  };
  const toReview = events.filter((e) => e.needs_review).length;
  const isEventView = route.view === 'dates' || route.view === 'review';
  const active = (courses ?? []).filter((c) => c.enabled);
  const course = active.find((c) => c.id === route.courseId) ?? null;

  // A new account has nothing to show until Canvas is connected, so it starts in Settings. Help can still be read.
  const unconnected = Boolean(me && !me.canvas_connected && !courses?.length);
  const view = unconnected ? (route.view === 'help' ? 'help' : 'settings') : route.view === 'signin' ? 'dates' : route.view;
  // What the open detail pane shows of its event, so the pane reloads when a row action changes it.
  const openEvent = isEventView ? events.find((e) => e.id === route.sourceId) : undefined;
  const openStamp = openEvent ? [openEvent.user_status, openEvent.title, openEvent.date, openEvent.time, openEvent.on_calendar, openEvent.needs_review].join('|') : '';

  const onePane = view === 'settings' || view === 'help';

  // Name the page in the browser tab.
  const screenName = view === 'course' ? (course?.code ?? 'Course') : { dates: 'Dates', review: 'To review', changes: 'What changed', settings: 'Settings', help: 'Help' }[view];
  useEffect(() => {
    if (signedOut) document.title = route.view === 'help' ? 'Help - Easel' : 'Sign in - Easel';
    else if (!route.sourceId) document.title = `${screenName} - Easel`;
  }, [screenName, route.sourceId, signedOut, route.view]);

  // Where focus goes when the user navigates. Keyed on the address only, so data arriving
  // after load (a course's name, a new account being sent to Settings) never moves focus.
  //  - to another screen: the top of the new content, not left behind on a link in the rail;
  //  - closing a detail: back to the item it was opened from, so the user carries on from there.
  const place = `${route.view}/${route.courseId ?? ''}`;
  const last = useRef({ place, sourceId: route.sourceId });
  useEffect(() => {
    const was = last.current;
    last.current = { place, sourceId: route.sourceId };
    if (route.sourceId) return; // a detail is open; it takes focus itself
    detailClosed();
    if (was.place === place && was.sourceId) {
      requestAnimationFrame(() => (document.querySelector<HTMLElement>(`main a[href$="/${was.sourceId}"]`) ?? document.querySelector<HTMLElement>('main'))?.focus());
    } else if (was.place !== place) {
      focusOn('main');
    }
  }, [place, route.sourceId]);

  // What was announced is cleared after a while, so it is not met again by someone reading the page from the top.
  useEffect(() => {
    if (!spoken) return;
    const t = setTimeout(() => setSpoken(''), 8000);
    return () => clearTimeout(t);
  }, [spoken]);
  // The walkthrough for this screen, until the account has finished or skipped it.
  const introFor: Screen | null = me && courses && !error && view !== 'help' && !(view === 'course' && !course) && !me.intro_seen.includes(view) ? view : null;

  // Every hook is above this point; these early returns must stay below them.
  // Help can be read without signing in.
  if (signedOut && route.view === 'help') return <main className="help-page"><Help section={route.section ?? null} signedOut /></main>;
  if (signedOut) return <SignIn message={lostSession ? 'You were signed out. Sign in again to continue.' : route.view === 'signin' ? (route.message ?? null) : null} />;

  return (
    <div className={`app ${route.sourceId && !onePane ? 'has-detail' : ''} ${view === 'dates' ? 'wide-list' : ''} ${onePane ? 'one-pane' : ''}`}>
      <a
        className="skip"
        href="#content"
        onClick={(e) => {
          e.preventDefault();
          // With an item open on a narrow screen the list is hidden and the detail is the content.
          focusOn(document.querySelector<HTMLElement>('main')?.offsetParent ? 'main' : '.detail h1');
        }}
      >
        Skip to content
      </a>
      <p className="sr-only" role="status" aria-live="polite">
        {spoken}
      </p>
      <nav className="rail" aria-label="Main">
        <a className="brand" href={unconnected ? '#/settings' : '#/dates'}>
          Easel
        </a>
        {unconnected ? (
          // Nothing to open yet: say so, instead of links that lead nowhere.
          <p className="rail-note">Dates, To review and What changed appear here once Canvas is connected.</p>
        ) : (
          <>
            <a className="rail-link" href="#/dates" aria-current={view === 'dates' ? 'page' : undefined}>
              <span>Dates</span>
            </a>
            <a className="rail-link" href="#/review" aria-current={view === 'review' ? 'page' : undefined}>
              <span>To review</span>
              {toReview > 0 && <span className="count">{toReview}</span>}
            </a>
            <a className="rail-link" href="#/changes" aria-current={view === 'changes' ? 'page' : undefined}>
              <span>What changed</span>
              {changes.length > 0 && <span className="count">{changes.length}</span>}
            </a>
          </>
        )}
        <h2 className="rail-heading">Courses</h2>
        <ul className="course-list">
          {active.map((c) => (
            <li key={c.id}>
              <a href={href({ view: 'course', courseId: c.id })} aria-current={view === 'course' && course?.id === c.id ? 'page' : undefined}>
                <span className="chip" style={{ background: pigment(c.id) }} aria-hidden />
                <span>
                  <span className="course-code">{c.code}</span>
                  <span className="course-name">{courseTitle(c)}</span>
                </span>
              </a>
            </li>
          ))}
        </ul>
        <SyncControl status={status} problem={syncProblem} onStart={startSync} />
        {me && (
          <a className="rail-link account" href="#/settings" aria-current={view === 'settings' ? 'page' : undefined}>
            <span>Settings</span>
            <span className="count">{me.email.split('@')[0]}</span>
          </a>
        )}
        {/* Goes to the part of Help about the screen you are on. */}
        <a className="rail-link" href={helpHref(view)} aria-current={view === 'help' ? 'page' : undefined}>
          <span>Help</span>
        </a>
      </nav>

      <main className="list-pane" id="content" tabIndex={-1}>
        {introFor && <Intro key={introFor} screen={introFor} onDone={() => api.introSeen(introFor).then((m) => (setMe(m), focusOn('main')))} />}
        {error ? (
          <div className="empty" role="alert">
            <h2>{unreachable ? 'Easel can\u2019t be reached' : 'Something went wrong'}</h2>
            <p>{unreachable ? 'Check your connection, then try again.' : `Easel couldn\u2019t load your courses and dates (${error}). Try again in a moment.`}</p>
            <div className="actions">
              <button className="primary" onClick={() => setVersion((v) => v + 1)}>Try again</button>
            </div>
            {/* For whoever is running Easel on their own computer; a student on the hosted site never sees it. */}
            {unreachable && ['localhost', '127.0.0.1'].includes(location.hostname) && (
              <p className="muted">Running Easel yourself? Start the server with <code>npm run dev</code>.</p>
            )}
          </div>
        ) : view === 'help' ? (
          <Help section={route.section ?? null} signedOut={false} />
        ) : !courses ? null : view === 'settings' && me ? (
          <Settings me={me} courses={courses} onMe={(m) => {
            // Connecting Canvas sends a new account from Settings to Dates without the address changing, so focus is placed by hand.
            if (!me.canvas_connected && m.canvas_connected) (announce('Canvas connected. Easel is reading your courses.'), focusOn('main'));
            setMe(m);
            setVersion((v) => v + 1);
          }} onCourses={(c) => (setCourses(c), setVersion((v) => v + 1))} />
        ) : route.view === 'course' && course ? (
          <CoursePane key={`${course.id}-${version}`} course={course} color={pigment(course.id)} selected={route.sourceId} />
        ) : route.view === 'changes' ? (
          <ChangesPane changes={changes} courses={active} pigment={pigment} selected={route.sourceId} hasSynced={Boolean(status?.last)} />
        ) : route.view === 'review' ? (
          <ReviewPane events={events} pigment={pigment} selected={route.sourceId} onDecide={(id, status) => api.updateEvent(id, { status }).then(reloadEvents)} />
        ) : (
          <DatesPane events={events} pigment={pigment} selected={route.sourceId} />
        )}
      </main>

      <section className="detail-pane" aria-label="Details">
        {route.sourceId && isEventView ? (
          <EventDetail key={`${route.sourceId}-${version}`} id={route.sourceId} stamp={openStamp} pigment={pigment} backHref={href({ view: route.view })} backLabel={route.view === 'review' ? 'Back to To review' : 'Back to dates'} onChanged={reloadEvents} />
        ) : route.sourceId ? (
          <Detail
            key={`${route.sourceId}-${version}`}
            id={route.sourceId}
            pigment={pigment}
            backHref={href({ view: route.view, courseId: route.courseId })}
            linkTo={(id) => href({ view: route.view, courseId: route.courseId, sourceId: id })}
          />
        ) : (
          <div className="empty quiet">
            <p>{isEventView ? 'Choose a date to see where it comes from and to confirm or correct it.' : 'Choose an item to see what it says, what it links to, and how it has changed.'}</p>
          </div>
        )}
      </section>
    </div>
  );
}

function SyncControl({ status, problem, onStart }: { status: SyncStatus | null; problem: string | null; onStart: () => void }) {
  if (!status) return null;
  return (
    <div className="sync">
      <button onClick={onStart} disabled={status.running}>
        {status.running ? 'Checking Canvas…' : 'Check Canvas now'}
      </button>
      <p role="status">
        {status.running
          ? status.course
            ? `Reading ${status.course}. This takes about two minutes.`
            : 'Starting.'
          : problem
            ? problem
            : status.error
              ? `Last check failed: ${status.error}`
            : status.last
              ? `Checked ${fmtAgo(status.last.finished_at)}`
              : 'Not checked yet'}
      </p>
      {!status.running && status.unread > 0 && !status.autoExtract && (
        <p>
          {status.unread} changed {status.unread === 1 ? 'document hasn’t' : 'documents haven’t'} been read for dates yet.
        </p>
      )}
    </div>
  );
}

function CoursePane({ course, color, selected }: { course: Course; color: string; selected: number | null }) {
  const [rows, setRows] = useState<SourceRow[] | null>(null);
  const kinds = KIND_ORDER.filter((k) => course.counts[k]);
  const [kind, setKind] = useState<Kind>(kinds[0] ?? 'assignment');
  const [query, setQuery] = useState('');

  const [problem, setProblem] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    setProblem(null);
    api.sources(course.id).then(setRows, (e) => setProblem(errorText(e)));
  }, [course.id, attempt]);

  const shown = useMemo(() => {
    const q = query.trim().toLowerCase();
    const list = (rows ?? []).filter((r) => (q ? r.title.toLowerCase().includes(q) : r.kind === kind));
    const byTitle = (a: SourceRow, b: SourceRow) => a.title.localeCompare(b.title, undefined, { numeric: true });
    if (q) return list.sort(byTitle);
    if (kind === 'assignment') return list.sort((a, b) => (a.date ?? '9').localeCompare(b.date ?? '9') || byTitle(a, b));
    if (kind === 'announcement' || kind === 'discussion') return list.sort((a, b) => (b.date ?? '').localeCompare(a.date ?? ''));
    return list.sort(byTitle);
  }, [rows, kind, query]);
  // Say how many results a search has, since nothing else tells a screen-reader user the list changed.
  useEffect(() => {
    if (!query.trim() || !rows) return;
    const t = setTimeout(() => announce(shown.length === 0 ? `Nothing in ${course.code} matches.` : `${shown.length} ${shown.length === 1 ? 'item' : 'items'} in ${course.code}.`), 600);
    return () => clearTimeout(t);
  }, [query, shown.length]);

  return (
    <>
      <header className="course-head" style={{ background: color }}>
        <h1>{course.code}</h1>
        <p>{courseTitle(course)}</p>
      </header>
      <div className="filters">
        <div className="kinds" role="group" aria-label="Kind of item">
          {kinds.map((k) => (
            <button key={k} aria-pressed={!query && k === kind} onClick={() => (setKind(k), setQuery(''))}>
              {KIND_LABEL[k][1]} <span className="count">{course.counts[k]}</span>
            </button>
          ))}
        </div>
        <input type="search" placeholder={`Search ${course.code} by title`} aria-label={`Search ${course.code} by title`} value={query} onChange={(e) => setQuery(e.target.value)} />
      </div>
      {problem ? (
        <div className="empty" role="alert">
          <p>Easel couldn't load {course.code} ({problem}).</p>
          <div className="actions">
            <button onClick={() => setAttempt((n) => n + 1)}>Try again</button>
          </div>
        </div>
      ) : rows && shown.length === 0 ? (
        <div className="empty quiet">
          <p>{query ? `Nothing in ${course.code} has “${query}” in its title.` : 'Nothing here yet.'}</p>
        </div>
      ) : (
        <ul className="rows" style={{ '--pigment': color } as React.CSSProperties}>
          {shown.map((r) => (
            <li key={r.id}>
              <a href={href({ view: 'course', courseId: course.id, sourceId: r.id })} aria-current={selected === r.id ? 'true' : undefined} className={r.deleted_at ? 'removed' : ''}>
                <span className="row-title">{r.title}</span>
                <span className="row-meta">
                  {query && <span>{KIND_LABEL[r.kind][0]}</span>}
                  <RowMeta row={r} />
                  {r.deleted_at ? <span className="tag removed">Removed</span> : r.revisions > 1 ? <span className="tag edited">Edited</span> : null}
                  {r.extraction_pending && <span className="tag late">Not read for dates yet</span>}
                </span>
              </a>
            </li>
          ))}
        </ul>
      )}
    </>
  );
}

function RowMeta({ row }: { row: SourceRow }) {
  if (row.kind === 'assignment') {
    const s = row.submission;
    const state = !s ? null : s.missing ? 'Missing' : s.workflow_state === 'graded' ? 'Graded' : s.submitted_at ? (s.late ? 'Submitted late' : 'Submitted') : 'Not submitted';
    return (
      <>
        <span>{row.date ? `Due ${fmtDate(row.date)}` : 'No due date'}</span>
        {state && <span className={state === 'Missing' ? 'warn' : ''}>{state}</span>}
      </>
    );
  }
  if (row.kind === 'file') return <span>{[fileTypeLabel(row.content_type), row.size != null ? fmtSize(row.size) : null].filter(Boolean).join(', ')}</span>;
  if (row.date) return <span>{fmtDate(row.date)}</span>;
  return null;
}

const CHANGE_VERB = { added: 'Added', changed: 'Edited', removed: 'Removed' } as const;

function ChangesPane({ changes, courses, pigment, selected, hasSynced }: { changes: Change[]; courses: Course[]; pigment: (id: number) => string; selected: number | null; hasSynced: boolean }) {
  const code = useCallback((id: number) => courses.find((c) => c.id === id)?.code ?? '', [courses]);
  const days = useMemo(() => {
    const groups = new Map<string, Change[]>();
    for (const c of changes) {
      const day = fmtDay(c.at);
      groups.set(day, [...(groups.get(day) ?? []), c]);
    }
    return [...groups];
  }, [changes]);

  return (
    <>
      <header className="plain-head">
        <h1>What changed</h1>
        <p>Everything your instructors added, edited or removed since Easel first read each course.</p>
      </header>
      {changes.length === 0 ? (
        <div className="empty quiet">
          <p>{hasSynced ? 'Nothing has changed since Easel first read your courses. Check Canvas again to look for updates.' : 'Easel hasn’t read your courses yet. Use “Check Canvas now” to start.'}</p>
        </div>
      ) : (
        days.map(([day, list]) => (
          <section key={day}>
            <h2 className="day">{day}</h2>
            <ul className="rows">
              {list.map((c, i) => (
                <li key={`${c.id}-${c.revision_id}-${i}`} style={{ '--pigment': pigment(c.course_id) } as React.CSSProperties}>
                  <a href={href({ view: 'changes', sourceId: c.id })} aria-current={selected === c.id ? 'true' : undefined}>
                    <span className="row-title">{c.title}</span>
                    <span className="row-meta">
                      <span>{code(c.course_id)}</span>
                      <span>{KIND_LABEL[c.kind][0]}</span>
                      <span className={`tag ${c.type === 'removed' ? 'removed' : c.type === 'added' ? 'added' : 'edited'}`}>{CHANGE_VERB[c.type]}</span>
                    </span>
                  </a>
                </li>
              ))}
            </ul>
          </section>
        ))
      )}
    </>
  );
}
