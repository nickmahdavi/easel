import { useEffect, useState } from 'react';
import { announce, firstOpen, focusOn } from './announce.ts';
import { api, errorText, KIND_LABEL, TYPE_LABEL, type EventDetail as Event, type EventPatch } from './api.ts';
import { dateMoved, eventDay, eventState, eventTime, isUpdated } from './Dates.tsx';
import { fmtDate, fmtDay } from './util.ts';

type Props = { id: number; /** changes when the list's copy of this event changes */ stamp?: string; pigment: (courseId: number) => string; backHref: string; backLabel: string; onChanged: () => void };

const dayOf = (date: string) => fmtDay(date + 'T12:00:00');
/** "15:00" -> "3:00 PM", in the course's own time zone as the source stated it. */
const clock = (hhmm: string) => new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' }).format(new Date(`2000-01-01T${hhmm}:00`));

export function EventDetail({ id, stamp, pigment, backHref, backLabel, onChanged }: Props) {
  const [event, setEvent] = useState<Event | null>(null);
  const [error, setError] = useState<string | null>(null); // the event could not be loaded
  const [problem, setProblem] = useState<string | null>(null); // a change could not be saved
  const [editing, setEditing] = useState(false);

  useEffect(() => {
    setEvent(null);
    setEditing(false);
    api
      .event(id)
      .then((e) => {
        setEvent(e);
        document.title = `${e.title} - Easel`;
        if (firstOpen(`event:${id}`)) focusOn('.detail h1'); // the user just opened it: start reading here
        // Opening an event clears its "date changed" marker.
        if (isUpdated(e)) api.updateEvent(id, { viewed: true }).then(onChanged, () => {});
      })
      .catch((e) => setError(errorText(e)));
  }, [id]);

  // The same event was changed somewhere else on the page (a button on its row in To review):
  // show what it is now. Nothing typed into the edit form is touched.
  const [seen, setSeen] = useState(stamp);
  useEffect(() => {
    if (stamp === seen) return;
    setSeen(stamp);
    if (event) api.event(id).then(setEvent, () => {});
  }, [stamp]);

  if (error) return <div className="empty"><h2>Can't show this date</h2><p>{error}</p></div>;
  if (!event) return null;

  const save = async (patch: EventPatch, said: string) => {
    try {
      setEvent(await api.updateEvent(id, patch));
      setEditing(false);
      setProblem(null);
      onChanged();
      // The button that was pressed may be gone now; keep focus in the pane and say what happened.
      announce(said);
      focusOn('.detail h1');
    } catch (e) {
      // Nothing was saved. The pane, and whatever was typed into the edit form, stay as they are.
      const text = errorText(e);
      if (!text) return;
      setProblem(`Easel couldn't save that: ${text}. Nothing was changed; try again.`);
      announce(`Easel couldn't save that: ${text}. Nothing was changed.`);
    }
  };

  const state = eventState(event);
  const time = eventTime(event);
  const where =
    event.user_status === 'rejected'
      ? 'You removed this. It is not on your calendar.'
      : event.on_calendar
        ? 'On your calendar.'
        : 'Not on your calendar until you confirm it.';

  return (
    <article className="detail" style={{ '--pigment': pigment(event.course_id) } as React.CSSProperties}>
      <a className="back" href={backHref}>{backLabel}</a>
      <header>
        <p className="where">
          {event.course_code}, {TYPE_LABEL[event.type].toLowerCase()}, {event.priority} priority
        </p>
        <h1>{event.title}</h1>
        <p className="when">
          {/* A timed date is shown in the browser's time zone, like the list and the month; the day can differ from the course's. */}
          {dayOf(eventDay(event))}
          {time ? ` at ${time}` : ', all day'}
        </p>
      </header>

      {event.gone ? <p className="notice">No source mentions this date any more. It may have been cancelled.</p> : null}
      {event.conflict ? <p className="notice warn">Your sources give different dates for this. Easel is showing {event.canvas_dated ? 'the date set in Canvas' : 'the most recent one'}; check the sources below.</p> : null}
      {dateMoved(event) ? (
        <p className="notice warn">This date changed since you last looked.</p>
      ) : isUpdated(event) ? (
        <p className="notice warn">A source for this date was edited since you last looked. The date itself has not changed.</p>
      ) : null}

      <section className="decide">
        <p>
          {where}
          {state.label && event.user_status !== 'rejected' ? ` ${state.label}.` : ''}
          {event.edited ? ' You edited this date.' : ''}
        </p>
        {problem && <p className="notice save-problem">{problem}</p>}
        <div className="actions">
          {event.user_status !== 'confirmed' && (!event.on_calendar || event.needs_review) ? <button className="primary" onClick={() => save({ status: 'confirmed' }, 'Confirmed. This date is on your calendar.')}>Confirm this date</button> : null}
          {event.user_status !== 'rejected' && <button onClick={() => save({ status: 'rejected' }, 'Removed. This date is not on your calendar.')}>Not a real date</button>}
          {event.user_status && <button onClick={() => save({ status: null }, 'Your decision was undone.')}>Undo my decision</button>}
          {!editing && <button onClick={() => setEditing(true)}>Edit</button>}
        </div>
        {editing && <EditForm event={event} onSave={(p, said) => save(p, said)} onCancel={() => (setEditing(false), focusOn('.detail h1'))} />}
      </section>

      <section>
        <h2>Where this comes from</h2>
        <ul className="evidence">
          {event.evidence.map((v, i) => (
            <li key={i}>
              <p className="evidence-head">
                <a href={`#/course/${event.course_id}/${v.source_id}`}>{v.source_title}</a>
                <span className="muted"> {KIND_LABEL[v.source_kind][0]}, {v.from_canvas ? 'updated' : 'posted'} {fmtDate(v.source_date)}</span>
              </p>
              <blockquote>{v.quote}</blockquote>
              <p className="evidence-says">
                Says {dayOf(v.date)}
                {v.time ? ` at ${clock(v.time)}` : ''}
                {v.time && otherZone(event.time_zone) ? ` (${event.time_zone} time)` : ''}
                {v.date !== event.source_date ? <span className="tag removed">Different date</span> : null}
                {v.changes_earlier_date ? <span className="tag edited">Announces a change</span> : null}
                {!v.from_canvas && <span className="muted"> {v.confidence} confidence</span>}
              </p>
              {v.note && <p className="muted">{v.note}</p>}
            </li>
          ))}
        </ul>
      </section>
    </article>
  );
}

/** True when the browser is not in the course's time zone, so times quoted from sources need their zone named. */
const otherZone = (zone: string | null) => Boolean(zone) && Intl.DateTimeFormat().resolvedOptions().timeZone !== zone;

function EditForm({ event, onSave, onCancel }: { event: Event; onSave: (p: EventPatch, said: string) => void; onCancel: () => void }) {
  const [title, setTitle] = useState(event.title);
  const [date, setDate] = useState(event.date);
  const [time, setTime] = useState(event.time ?? '');
  return (
    <form
      className="edit"
      onKeyDown={(e) => e.key === 'Escape' && onCancel()}
      onSubmit={(e) => {
        e.preventDefault();
        // Only send what differs from the sources, so later source changes still come through for the rest.
        onSave({
          title: title.trim() && title.trim() !== event.source_title ? title.trim() : null,
          date: date !== event.source_date ? date : null,
          time: time === (event.source_time ?? '') ? null : time,
        }, 'Changes saved.');
      }}
    >
      <label>
        Title
        <input value={title} onChange={(e) => setTitle(e.target.value)} required pattern=".*\S.*" title="Enter a title" autoFocus />
      </label>
      <label>
        Date
        <input type="date" value={date} onChange={(e) => setDate(e.target.value)} required />
      </label>
      <label>
        Time ({event.time_zone ?? 'course'} time; leave empty for all day)
        <input type="time" value={time} onChange={(e) => setTime(e.target.value)} />
      </label>
      <div className="actions">
        <button className="primary" type="submit">Save changes</button>
        <button type="button" onClick={onCancel}>Cancel</button>
        {event.edited ? <button type="button" onClick={() => onSave({ title: null, date: null, time: null }, 'Your edits were removed. This date shows what the sources say.')}>Use what the sources say</button> : null}
      </div>
    </form>
  );
}
