import { useEffect, useMemo, useState } from 'react';
import { announce, focusOn } from './announce.ts';
import { api, errorText, TYPE_LABEL, type CourseEvent } from './api.ts';
import { fmtDay } from './util.ts';

const pad = (n: number) => String(n).padStart(2, '0');
const ymd = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const timeFmt = new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' });
const monthFmt = new Intl.DateTimeFormat(undefined, { month: 'long', year: 'numeric' });

/** The day an event falls on in the browser's time zone. All-day events keep their calendar date. */
export const eventDay = (e: CourseEvent) => (e.starts_at ? ymd(new Date(e.starts_at)) : e.date);
export const eventTime = (e: CourseEvent) => (e.starts_at ? timeFmt.format(new Date(e.starts_at)) : null);

/** One word for where an event stands, plus the style that goes with it. Always shown as text too, never by style alone. */
export function eventState(e: CourseEvent, today = ymd(new Date())): { label: string | null; cls: string } {
  if (e.user_status === 'rejected') return { label: 'Removed by you', cls: 'rejected' };
  if (e.needs_review) return { label: e.conflict ? 'Sources disagree' : 'Unconfirmed', cls: 'tentative' };
  const s = e.submission;
  if (s?.missing) return { label: 'Missing', cls: 'late' };
  // Once work is graded that is its state, even if it went in late.
  if (s?.graded) return { label: 'Graded', cls: 'graded done' };
  if (s?.late) return { label: 'Late', cls: 'late' };
  if (s?.submitted) return { label: 'Submitted', cls: 'done' };
  if (eventDay(e) < today) return { label: null, cls: 'done' };
  return { label: null, cls: '' };
}
const unseen = (at: string | null, viewed: string | null) => Boolean(at && (!viewed || viewed < at));
/** The date or time moved since the student last opened the event. */
export const dateMoved = (e: CourseEvent) => unseen(e.changed_at, e.viewed_at);
/** Anything about it changed since then: the date, or the text of a source behind it. Shown in bold until opened. */
export const isUpdated = (e: CourseEvent) => dateMoved(e) || unseen(e.source_edited_at, e.viewed_at);
export const updateLabel = (e: CourseEvent) => (dateMoved(e) ? 'Date changed' : isUpdated(e) ? 'Updated' : null);

const TOO_NARROW_FOR_MONTH = '(max-width: 679px)';

type PaneProps = { events: CourseEvent[]; pigment: (courseId: number) => string; selected: number | null };

export function DatesPane({ events, pigment, selected }: PaneProps) {
  // A month needs about 90 px a day to show a title in whole words. Below that width only the list is offered.
  const [chosen, setMode] = useState<'month' | 'list'>('month');
  const [narrow, setNarrow] = useState(() => matchMedia(TOO_NARROW_FOR_MONTH).matches);
  useEffect(() => {
    const q = matchMedia(TOO_NARROW_FOR_MONTH);
    const on = () => setNarrow(q.matches);
    q.addEventListener('change', on);
    return () => q.removeEventListener('change', on);
  }, []);
  const mode = narrow ? 'list' : chosen;
  const [month, setMonth] = useState(() => {
    const d = new Date();
    return new Date(d.getFullYear(), d.getMonth(), 1);
  });
  const shown = useMemo(() => events.filter((e) => e.user_status !== 'rejected'), [events]);
  const byDay = useMemo(() => {
    const map = new Map<string, CourseEvent[]>();
    for (const e of shown) map.set(eventDay(e), [...(map.get(eventDay(e)) ?? []), e]);
    return map;
  }, [shown]);
  const today = ymd(new Date());

  // Six rows of seven days, starting on the Sunday on or before the 1st.
  const cells = useMemo(() => {
    const start = new Date(month.getFullYear(), month.getMonth(), 1 - month.getDay());
    return Array.from({ length: 42 }, (_, i) => new Date(start.getFullYear(), start.getMonth(), start.getDate() + i));
  }, [month]);
  const weeks = cells.slice(35).some((d) => d.getMonth() === month.getMonth()) ? 6 : 5;
  const step = (n: number) => setMonth(new Date(month.getFullYear(), month.getMonth() + n, 1));

  return (
    <>
      <header className="plain-head dates-head">
        <div>
          <h1>Dates</h1>
          <p>Every deadline and exam Easel found, from Canvas and from your course documents.</p>
        </div>
        <div className="seg" role="group" aria-label="View" hidden={narrow}>
          <button aria-pressed={mode === 'month'} onClick={() => setMode('month')}>Month</button>
          <button aria-pressed={mode === 'list'} onClick={() => setMode('list')}>List</button>
        </div>
      </header>

      {events.length === 0 ? (
        <div className="empty quiet">
          <p>No dates yet. Easel shows them here once it has read your courses.</p>
        </div>
      ) : mode === 'month' ? (
        <section className="month" aria-label={monthFmt.format(month)}>
          <div className="month-nav">
            <h2 aria-live="polite">{monthFmt.format(month)}</h2>
            <button onClick={() => step(-1)}>Earlier</button>
            <button onClick={() => setMonth(new Date(new Date().getFullYear(), new Date().getMonth(), 1))}>Today</button>
            <button onClick={() => step(1)}>Later</button>
          </div>
          {/* Not an ARIA grid: it is a plain layout of days, each announcing its own full date, and the dates in it are ordinary links. */}
          <div className="grid">
            <div className="weekdays" aria-hidden>
              {['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].map((d) => (
                <span key={d}>{d}</span>
              ))}
            </div>
            {Array.from({ length: weeks }, (_, w) => (
              <div className="week" key={w}>
                {cells.slice(w * 7, w * 7 + 7).map((d) => {
                  const key = ymd(d);
                  return (
                    <div key={key} className={`day-cell ${d.getMonth() !== month.getMonth() ? 'outside' : ''} ${key === today ? 'today' : ''}`} aria-current={key === today ? 'date' : undefined}>
                      <span className="day-num">
                        <span aria-hidden>{d.getDate()}</span>
                        <span className="sr-only">{fmtDay(key + 'T12:00:00')}{key === today ? ', today' : ''}</span>
                      </span>
                      {(byDay.get(key) ?? []).map((e) => (
                        <EventPill key={e.id} event={e} color={pigment(e.course_id)} selected={selected === e.id} today={today} />
                      ))}
                    </div>
                  );
                })}
              </div>
            ))}
          </div>
          <Legend />
        </section>
      ) : (
        <EventList events={shown} pigment={pigment} selected={selected} view="dates" />
      )}
      <FeedBox />
    </>
  );
}

function EventPill({ event: e, color, selected, today }: { event: CourseEvent; color: string; selected: boolean; today: string }) {
  const state = eventState(e, today);
  const moved = isUpdated(e);
  // The link's name is its visible text (title, state) followed by the rest for screen readers.
  const rest = [e.course_code, eventTime(e) ?? 'all day', updateLabel(e)?.toLowerCase()].filter(Boolean).join(', ');
  return (
    <a href={`#/dates/${e.id}`} className={`pill ${state.cls} ${moved ? 'moved' : ''}`} style={{ '--pigment': color } as React.CSSProperties} aria-current={selected ? 'true' : undefined} title={`${e.title}, ${rest}`}>
      <span className="pill-title">{e.title}</span>
      {state.label && <span className="pill-state">{state.label}</span>}
      <span className="sr-only">, {rest}</span>
    </a>
  );
}

function Legend() {
  return (
    <ul className="legend" aria-label="What the styles mean">
      <li><span className="pill done"><span className="pill-title">Done or past</span></span></li>
      <li><span className="pill graded"><span className="pill-title">Graded</span></span></li>
      <li><span className="pill late"><span className="pill-title">Late or missing</span></span></li>
      <li><span className="pill tentative"><span className="pill-title">Unconfirmed</span></span></li>
      <li><span className="pill moved"><span className="pill-title">Updated</span></span></li>
    </ul>
  );
}

function EventList({ events, pigment, selected, view, actions }: PaneProps & { view: 'dates' | 'review'; actions?: (e: CourseEvent) => React.ReactNode }) {
  const days = useMemo(() => {
    const groups = new Map<string, CourseEvent[]>();
    for (const e of [...events].sort((a, b) => eventDay(a).localeCompare(eventDay(b)) || (a.starts_at ?? '').localeCompare(b.starts_at ?? ''))) {
      groups.set(eventDay(e), [...(groups.get(eventDay(e)) ?? []), e]);
    }
    return [...groups];
  }, [events]);
  const today = ymd(new Date());
  // Open the list at today rather than at the start of term.
  useEffect(() => {
    if (view === 'dates') document.querySelector('.day.upcoming')?.scrollIntoView({ block: 'start' });
  }, [view, days.length]);
  let markedUpcoming = false;

  return (
    <>
      {days.map(([day, list]) => {
        const upcoming = !markedUpcoming && day >= today;
        if (upcoming) markedUpcoming = true;
        return (
          <section key={day}>
            <h2 className={`day ${upcoming ? 'upcoming' : ''}`}>{fmtDay(day + 'T12:00:00')}{day === today ? ', today' : ''}</h2>
            <ul className="rows">
              {list.map((e) => {
                const state = eventState(e, today);
                return (
                  <li key={e.id} style={{ '--pigment': pigment(e.course_id) } as React.CSSProperties} className="event-row">
                    <a href={`#/${view}/${e.id}`} aria-current={selected === e.id ? 'true' : undefined}>
                      <span className={`row-title ${state.cls.includes('done') ? 'struck' : ''} ${isUpdated(e) ? 'moved' : ''}`}>{e.title}</span>
                      <span className="row-meta">
                        <span className="course-tag"><span className="chip small" aria-hidden />{e.course_code}</span>
                        <span>{TYPE_LABEL[e.type]}</span>
                        <span>{eventTime(e) ?? 'All day'}</span>
                        {state.label && <span className={`tag ${state.cls.split(' ')[0]}`}>{state.label}</span>}
                        {e.priority === 'high' && <span>High priority</span>}
                        {updateLabel(e) && <span className="tag edited">{updateLabel(e)}</span>}
                      </span>
                    </a>
                    {actions?.(e)}
                  </li>
                );
              })}
            </ul>
          </section>
        );
      })}
    </>
  );
}

export function ReviewPane({ events, pigment, selected, onDecide }: PaneProps & { onDecide: (id: number, status: 'confirmed' | 'rejected' | null) => Promise<unknown> }) {
  // Dates removed on this visit stay in their place with an Undo, so a slip is one press away from being put right.
  const [justRemoved, setJustRemoved] = useState<number[]>([]);
  const [problem, setProblem] = useState<string | null>(null);
  const queue = events.filter((e) => e.needs_review || (e.user_status === 'rejected' && justRemoved.includes(e.id)));
  const rejected = events.filter((e) => e.user_status === 'rejected' && !justRemoved.includes(e.id));

  /** Says what happened only once Easel has saved it; says what went wrong if it has not. */
  const decide = async (e: CourseEvent, status: 'confirmed' | 'rejected' | null, said: string, focus: string) => {
    try {
      await onDecide(e.id, status);
      setProblem(null);
      setJustRemoved((ids) => (status === 'rejected' ? [...ids, e.id] : ids.filter((id) => id !== e.id)));
      announce(said);
      focusOn(focus);
    } catch (err) {
      const text = errorText(err);
      if (!text) return;
      setProblem(`Easel couldn't save your decision about ${e.title}: ${text}. Try again.`);
      announce(`Easel couldn't save your decision about ${e.title}. Try again.`);
    }
  };

  return (
    <>
      <header className="plain-head">
        <h1>To review</h1>
        <p>Dates Easel isn't sure about. They stay off your calendar until you confirm them, except a date set in Canvas, which stays on with a note that your sources disagree.</p>
      </header>
      {problem && <p className="notice pane-notice">{problem}</p>}
      {queue.length === 0 ? (
        <div className="empty quiet">
          <p>Nothing to review. Easel is confident about every date it found.</p>
        </div>
      ) : (
        <EventList
          events={queue}
          pigment={pigment}
          selected={selected}
          view="review"
          actions={(e) =>
            e.user_status === 'rejected' ? (
              <span className="row-actions">
                <button data-undo={e.id} aria-label={`Undo removing ${e.title}`} onClick={() => decide(e, null, `${e.title} is back in To review.`, 'main h1')}>
                  Undo
                </button>
              </span>
            ) : (
              <span className="row-actions">
                {/* A confirmed row leaves the list, taking focus with it; put focus somewhere sensible and say what happened. */}
                <button aria-label={`Confirm ${e.title}`} onClick={() => decide(e, 'confirmed', `Confirmed ${e.title}. It is now on your calendar.`, 'main h1')}>
                  Confirm
                </button>
                <button aria-label={`Not a real date: ${e.title}`} onClick={() => decide(e, 'rejected', `Removed ${e.title}. Undo is available.`, `[data-undo="${e.id}"]`)}>
                  Not a real date
                </button>
              </span>
            )
          }
        />
      )}
      {rejected.length > 0 && (
        <details className="rejected-dates">
          <summary>Rejected dates ({rejected.length})</summary>
          <p className="muted">Dates you said were not real. They are off your calendar and stay off unless you restore them.</p>
          <EventList
            events={rejected}
            pigment={pigment}
            selected={selected}
            view="review"
            actions={(e) => (
              <span className="row-actions">
                <button aria-label={`Restore ${e.title}`} onClick={() => decide(e, null, `Restored ${e.title}.`, '.rejected-dates summary')}>
                  Restore
                </button>
              </span>
            )}
          />
        </details>
      )}
    </>
  );
}

function FeedBox() {
  const [url, setUrl] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const failed = (what: string) => (e: unknown) => {
    const text = errorText(e);
    if (text) (setProblem(`${what}: ${text}.`), announce(`${what}.`));
  };
  useEffect(() => {
    api.feed().then((f) => setUrl(f.url), failed('Easel couldn’t load your calendar link'));
  }, []);
  if (!url)
    return problem ? (
      <section className="feed">
        <h2>Subscribe in your calendar app</h2>
        <p className="notice">{problem} Reload the page to try again.</p>
      </section>
    ) : null;
  return (
    <section className="feed">
      <h2>Subscribe in your calendar app</h2>
      <p>
Confirmed dates appear in your calendar app and stay up to date. While Easel runs on this computer, only calendar apps on this computer can reach the link; Google Calendar and Outlook on the web need Easel hosted online.
      </p>
      {problem && <p className="notice">{problem}</p>}
      <div className="feed-row">
        <input readOnly value={url} aria-label="Calendar link" onFocus={(e) => e.target.select()} />
        <button
          onClick={async () => {
            try {
              await navigator.clipboard.writeText(url);
            } catch {
              // Browsers refuse the clipboard on some pages; the link is in the box to copy by hand.
              setProblem('Your browser didn’t allow copying. Select the link in the box and copy it yourself.');
              announce('Your browser didn’t allow copying. Select the link in the box and copy it yourself.');
              document.querySelector<HTMLInputElement>('.feed-row input')?.focus();
              return;
            }
            setProblem(null);
            announce('Calendar link copied.');
            setCopied(true);
            setTimeout(() => setCopied(false), 2000);
          }}
        >
          {copied ? 'Copied' : 'Copy link'}
        </button>
        <a className="button" href={url.replace(/^https?:/, 'webcal:')}>Add to Apple Calendar</a>
        <a className="button" href={`https://calendar.google.com/calendar/r?cid=${encodeURIComponent(url.replace(/^https?:/, 'webcal:'))}`} target="_blank" rel="noreferrer">Add to Google Calendar</a>
        <a className="button" href={`https://outlook.live.com/calendar/0/addfromweb?url=${encodeURIComponent(url)}&name=Easel`} target="_blank" rel="noreferrer">Add to Outlook</a>
        <button
          onClick={() => {
            if (confirm('Replace the calendar link? The old link stops working, and calendar apps using it will need the new one.'))
              api.rotateFeed().then((f) => (setUrl(f.url), setProblem(null), announce('Calendar link replaced. The old link no longer works.')), failed('Easel couldn’t replace the link'));
          }}
        >
          Replace link
        </button>
      </div>
    </section>
  );
}
