import { useEffect, useMemo, useRef, useState } from 'react';
import { firstOpen, focusOn } from './announce.ts';
import { api, KIND_LABEL, type Link, type Revision, type Source } from './api.ts';
import { diffWords, fileTypeLabel, fmtDateTime, fmtSize, htmlToText, safeHtml } from './util.ts';

type Props = { id: number; pigment: (courseId: number) => string; backHref: string; linkTo: (id: number) => string };

const HTML_FIELD: Partial<Record<Source['kind'], string>> = {
  assignment: 'description',
  announcement: 'message',
  discussion: 'message',
  page: 'body',
  syllabus: 'body',
  calendar_event: 'description',
};

export function Detail({ id, pigment, backHref, linkTo }: Props) {
  const [source, setSource] = useState<Source | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    setSource(null);
    api.source(id).then(
      (s) => {
        setSource(s);
        document.title = `${s.title} - Easel`;
        if (firstOpen(`source:${id}`)) focusOn('.detail h1'); // the user just opened it: start reading here
      },
      (e: Error) => setError(e.message),
    );
  }, [id]);

  if (error) return <div className="empty"><h2>Can't show this item</h2><p>{error}</p></div>;
  if (!source) return null;

  const current = source.revisions[0];
  const c = current.content;
  const htmlField = HTML_FIELD[source.kind];
  const origin = source.html_url ? new URL(source.html_url).origin : '';

  return (
    <article className="detail" style={{ '--pigment': pigment(source.course_id) } as React.CSSProperties}>
      <a className="back" href={backHref}>Back to list</a>
      <header>
        <p className="where">
          {source.course_code}, {KIND_LABEL[source.kind][0].toLowerCase()}
        </p>
        <h1>{source.title}</h1>
        {source.html_url && (
          <a href={source.html_url} target="_blank" rel="noreferrer">
            Open in Canvas
          </a>
        )}
      </header>

      {source.deleted_at && (
        <p className="notice">Removed from Canvas on {fmtDateTime(source.deleted_at)}. This is the last version Easel saw.</p>
      )}

      {source.extraction_pending && (
        <p className="notice warn">
          Easel couldn't read this for dates. {source.extraction_failed ? 'It has stopped trying, and will read it again if the document changes.' : 'It will try again the next time it checks Canvas.'}
        </p>
      )}

      <Facts source={source} content={c} />

      {htmlField && c[htmlField] && <HtmlFrame html={c[htmlField]} base={origin} />}
      {source.kind === 'module' && <ModuleItems items={c.items ?? []} />}
      {source.kind === 'file' && <FileView revision={current} skipped={source.state?.skipped} />}

      <Links title="Links to" links={source.linksTo} linkTo={linkTo} />
      <Links title="Linked from" links={source.linkedFrom} linkTo={linkTo} />

      <History source={source} />
    </article>
  );
}

function Facts({ source, content: c }: { source: Source; content: Record<string, any> }) {
  const facts: [string, string][] = [];
  const add = (label: string, value: string | null | undefined | false) => value && facts.push([label, value]);
  const sub = source.state?.submission;

  if (source.kind === 'assignment') {
    add('Due', c.due_at ? fmtDateTime(c.due_at) : 'No due date');
    add('Opens', c.unlock_at && fmtDateTime(c.unlock_at));
    add('Closes', c.lock_at && fmtDateTime(c.lock_at));
    add('Points', c.points_possible != null && String(c.points_possible));
    if (sub) {
      add('Your work', sub.missing ? 'Missing' : sub.submitted_at ? `Submitted ${fmtDateTime(sub.submitted_at)}${sub.late ? ' (late)' : ''}` : sub.workflow_state === 'graded' ? 'Graded' : 'Not submitted');
      add('Score', sub.score != null && `${sub.score}${c.points_possible != null ? ` of ${c.points_possible}` : ''}`);
    }
  } else if (source.kind === 'announcement' || source.kind === 'discussion') {
    add('Posted', c.posted_at && fmtDateTime(c.posted_at));
    add('By', c.author);
  } else if (source.kind === 'calendar_event') {
    add('Starts', c.start_at && fmtDateTime(c.start_at));
    add('Ends', c.end_at && fmtDateTime(c.end_at));
    add('Where', c.location);
  } else if (source.kind === 'file') {
    add('Type', fileTypeLabel(c.content_type));
    add('Size', c.size != null && fmtSize(c.size));
  } else if (source.kind === 'module') {
    add('Opens', c.unlock_at && fmtDateTime(c.unlock_at));
  }
  if (!facts.length) return null;
  return (
    <dl className="facts">
      {facts.map(([k, v]) => (
        <div key={k}>
          <dt>{k}</dt>
          <dd>{v}</dd>
        </div>
      ))}
    </dl>
  );
}

/** Instructor-written HTML, isolated in a frame that cannot run scripts. */
function HtmlFrame({ html, base }: { html: string; base: string }) {
  const ref = useRef<HTMLIFrameElement>(null);
  const [height, setHeight] = useState(80);
  const doc = useMemo(
    () => `<!doctype html><base href="${base}/" target="_blank"><style>
      html{font:16px/1.55 "IBM Plex Sans",system-ui,sans-serif;color:#171a1f}
      body{margin:0;overflow-wrap:anywhere} img,video{max-width:100%;height:auto}
      table{border-collapse:collapse;max-width:100%} td,th{border:1px solid #d9dde3;padding:4px 8px}
      a{color:#1f4fbf} pre{white-space:pre-wrap}
    </style>${safeHtml(html)}`,
    [html, base],
  );
  const measure = () => {
    const d = ref.current?.contentDocument;
    if (!d?.body) return;
    setHeight(d.documentElement.scrollHeight);
    new ResizeObserver(() => setHeight(d.documentElement.scrollHeight)).observe(d.body);
  };
  const focused = useFrameFocus(ref);
  return <iframe ref={ref} className={`html-frame ${focused ? 'frame-focused' : ''}`} title="Content from Canvas" sandbox="allow-same-origin allow-popups allow-popups-to-escape-sandbox" srcDoc={doc} style={{ height }} onLoad={measure} />;
}

/**
 * Whether keyboard focus is inside a frame. CSS cannot see it (`:focus` does not match the
 * frame element), but the window loses focus to the frame and document.activeElement names it.
 */
function useFrameFocus(ref: React.RefObject<HTMLIFrameElement | null>) {
  const [focused, setFocused] = useState(false);
  useEffect(() => {
    const check = () => setFocused(document.activeElement === ref.current);
    const leave = () => setFocused(false);
    addEventListener('blur', check);
    addEventListener('focus', leave);
    return () => (removeEventListener('blur', check), removeEventListener('focus', leave));
  }, [ref]);
  return focused;
}

function PdfFrame({ name, url }: { name: string; url: string }) {
  const ref = useRef<HTMLIFrameElement>(null);
  const focused = useFrameFocus(ref);
  return (
    <>
      {/* The browser's PDF viewer has many controls of its own; a new tab is the quicker way to read it with a keyboard. */}
      <p>
        <a href={url} target="_blank" rel="noreferrer">Open {name} in a new tab</a>
      </p>
      <iframe ref={ref} className={`pdf ${focused ? 'frame-focused' : ''}`} title={name} src={url} />
    </>
  );
}

const ITEM_TYPE: Record<string, string> = { File: 'File', Page: 'Page', Assignment: 'Assignment', Discussion: 'Discussion', Quiz: 'Quiz', ExternalUrl: 'Link', ExternalTool: 'External tool', SubHeader: '' };

function ModuleItems({ items }: { items: any[] }) {
  if (!items.length) return <p className="muted">This module is empty.</p>;
  return (
    <ul className="module-items">
      {items.map((it, i) =>
        it.type === 'SubHeader' ? (
          <li key={i} className="subhead">{it.title}</li>
        ) : (
          <li key={i} style={{ marginLeft: (it.indent ?? 0) * 16 }}>
            {it.external_url ? <a href={it.external_url} target="_blank" rel="noreferrer">{it.title}</a> : it.title}
            <span className="muted"> {ITEM_TYPE[it.type] ?? it.type}</span>
          </li>
        ),
      )}
    </ul>
  );
}

function FileView({ revision, skipped }: { revision: Revision; skipped?: string | null }) {
  const c = revision.content;
  if (!revision.blob_sha) {
    const why = skipped === 'locked' ? 'your instructor has locked it' : skipped === 'media' ? 'it is audio or video' : skipped === 'too large' ? 'it is over 100 MB' : 'the download failed';
    return <p className="notice">Easel doesn't have a copy of this file because {why}.</p>;
  }
  const url = `/api/blobs/${revision.blob_sha}`;
  if (c.content_type === 'application/pdf') return <PdfFrame name={c.name} url={url} />;
  if (/^image\/(png|jpeg|gif|webp)$/.test(c.content_type)) return <img className="image" src={url} alt={c.name} />;
  return (
    <p>
      <a href={url} download={c.name}>Download {c.name}</a>
    </p>
  );
}

function Links({ title, links, linkTo }: { title: string; links: Link[]; linkTo: (id: number) => string }) {
  if (!links.length) return null;
  return (
    <section>
      <h2>{title}</h2>
      <ul className="links">
        {links.map((l) => (
          <li key={l.id}>
            <a href={linkTo(l.id)} className={l.deleted_at ? 'removed' : ''}>{l.title}</a>
            <span className="muted"> {KIND_LABEL[l.kind][0]}</span>
          </li>
        ))}
      </ul>
    </section>
  );
}

const FIELD_LABEL: Record<string, string> = {
  name: 'Title', title: 'Title', description: 'Text', message: 'Text', body: 'Text',
  due_at: 'Due', unlock_at: 'Opens', lock_at: 'Closes', posted_at: 'Posted', start_at: 'Starts', end_at: 'Ends',
  points_possible: 'Points', submission_types: 'How to submit', items: 'Items', attachments: 'Attachments',
  sha256: 'File contents', size: 'Size', content_type: 'Type', location: 'Where', author: 'By', all_day: 'All day',
  position: 'Position', is_quiz: 'Quiz', modified_at: 'Modified',
};
const LONG_TEXT = new Set(['description', 'message', 'body']);

function show(field: string, value: unknown): string {
  if (value == null || value === '') return 'nothing';
  if (field.endsWith('_at') && typeof value === 'string') return fmtDateTime(value);
  if (field === 'size' && typeof value === 'number') return fmtSize(value);
  if (field === 'sha256') return 'a different file';
  if (Array.isArray(value)) return value.map((v) => (typeof v === 'object' && v ? (v.title ?? v.name ?? JSON.stringify(v)) : String(v))).join('\n');
  return String(value);
}

function History({ source }: { source: Source }) {
  const revs = source.revisions; // newest first
  return (
    <section className="history">
      <h2>History</h2>
      {revs.length === 1 ? (
        <p className="muted">No changes since Easel first saw this on {fmtDateTime(source.first_seen_at)}.</p>
      ) : (
        <ol>
          {revs.map((r, i) => {
            const prev = revs[i + 1];
            return (
              <li key={r.id}>
                <h3>{prev ? `Edited, seen ${fmtDateTime(r.fetched_at)}` : `First seen ${fmtDateTime(r.fetched_at)}`}</h3>
                {prev && <RevisionDiff before={prev.content} after={r.content} />}
              </li>
            );
          })}
        </ol>
      )}
    </section>
  );
}

function RevisionDiff({ before, after }: { before: Record<string, any>; after: Record<string, any> }) {
  const fields = [...new Set([...Object.keys(before), ...Object.keys(after)])].filter((f) => JSON.stringify(before[f]) !== JSON.stringify(after[f]));
  return (
    <dl className="diff">
      {fields.map((f) => {
        const long = LONG_TEXT.has(f) || Array.isArray(before[f]) || Array.isArray(after[f]);
        const a = LONG_TEXT.has(f) ? htmlToText(before[f] ?? '') : show(f, before[f]);
        const b = LONG_TEXT.has(f) ? htmlToText(after[f] ?? '') : show(f, after[f]);
        const parts = long ? diffWords(a === 'nothing' ? '' : a, b === 'nothing' ? '' : b) : null;
        return (
          <div key={f}>
            <dt>{FIELD_LABEL[f] ?? f}</dt>
            <dd>
              {parts ? (
                parts.length === 1 && parts[0].op === 'same' ? (
                  <span className="muted">Only formatting changed.</span>
                ) : (
                  <p className="words">
                    {parts.map((p, i) => (p.op === 'same' ? <span key={i}>{clip(p.text)}</span> : p.op === 'add' ? <ins key={i}>{p.text}</ins> : <del key={i}>{p.text}</del>))}
                  </p>
                )
              ) : long ? (
                <span className="muted">Too long to compare here.</span>
              ) : (
                <>
                  <del>{a}</del> <ins>{b}</ins>
                </>
              )}
            </dd>
          </div>
        );
      })}
    </dl>
  );
}

/** Shorten long unchanged runs so the edits are easy to find. */
function clip(text: string) {
  return text.length > 400 ? `${text.slice(0, 160)} […] ${text.slice(-160)}` : text;
}
