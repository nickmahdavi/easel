import { useEffect, useState } from 'react';
import { api, KIND_LABEL, TYPE_LABEL, type EventDetail as Event, type EventPatch } from './api.ts';
import { dateMoved, eventState, eventTime, isUpdated } from './Dates.tsx';
import { fmtDate, fmtDay } from './util.ts';

type Props = { id: number; pigment: (courseId: number) => string; backHref: string; onChanged: () => void };

const dayOf = (date: string) => fmtDay(date + 'T12:00:00');
/** "15:00" -> "3:00 PM", in the course's own time zone as the source stated it. */
const clock = (hhmm: string) => new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' }).format(new Date(`2000-01-01T${hhmm}:00`));

export function EventDetail({ id, pigment, backHref, onChanged }: Props) {
  const [event, setEvent] = useState<Event | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [editing, setEditing] = useState(false);

  useEffect(() => {
    setEvent(null);
    setEditing(false);
    api
      .event(id)
      .then((e) => {
        setEvent(e);
        // Opening an event clears its "date changed" marker.
        if (isUpdated(e)) api.updateEvent(id, { viewed: true }).then(onChanged);
      })
      .catch((e: Error) => setError(e.message));
  }, [id]);

  if (error) return <div className="empty"><h2>Can't show this date</h2><p>{error}</p></div>;
  if (!event) return null;

  const save = async (patch: EventPatch) => {
    try {
      setEvent(await api.updateEvent(id, patch));
      setEditing(false);
      setError(null);
      onChanged();
    } catch (e) {
      setError((e as Error).message);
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
      <a className="back" href={backHref}>Back to dates</a>
      <header>
        <p className="where">
          {event.course_code}, {TYPE_LABEL[event.type].toLowerCase()}, {event.priority} priority
        </p>
        <h1>{event.title}</h1>
        <p className="when">
          {dayOf(event.date)}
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
        <div className="actions">
          {event.user_status !== 'confirmed' && (!event.on_calendar || event.needs_review) ? <button className="primary" onClick={() => save({ status: 'confirmed' })}>Confirm this date</button> : null}
          {event.user_status !== 'rejected' && <button onClick={() => save({ status: 'rejected' })}>Not a real date</button>}
          {event.user_status && <button onClick={() => save({ status: null })}>Undo my decision</button>}
          {!editing && <button onClick={() => setEditing(true)}>Edit</button>}
        </div>
        {editing && <EditForm event={event} onSave={save} onCancel={() => setEditing(false)} />}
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

function EditForm({ event, onSave, onCancel }: { event: Event; onSave: (p: EventPatch) => void; onCancel: () => void }) {
  const [title, setTitle] = useState(event.title);
  const [date, setDate] = useState(event.date);
  const [time, setTime] = useState(event.time ?? '');
  return (
    <form
      className="edit"
      onSubmit={(e) => {
        e.preventDefault();
        // Only send what differs from the sources, so later source changes still come through for the rest.
        onSave({
          title: title.trim() && title.trim() !== event.source_title ? title.trim() : null,
          date: date !== event.source_date ? date : null,
          time: time === (event.source_time ?? '') ? null : time,
        });
      }}
    >
      <label>
        Title
        <input value={title} onChange={(e) => setTitle(e.target.value)} required />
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
        {event.edited ? <button type="button" onClick={() => onSave({ title: null, date: null, time: null })}>Use what the sources say</button> : null}
      </div>
    </form>
  );
}
