import { useEffect, useState } from 'react';
import { api, errorText, type AdminOverview, type AuthConfig, type Course, type Me } from './api.ts';
import { fmtAgo } from './util.ts';

/** Shown instead of the app when nobody is signed in. */
export function SignIn({ message }: { message: string | null }) {
  const [config, setConfig] = useState<AuthConfig | null>(null);
  const [email, setEmail] = useState('');
  const [error, setError] = useState(message);
  useEffect(() => {
    api.authConfig().then(setConfig, (e: Error) => setError(`Can't reach the Easel server: ${e.message}`));
  }, []);

  return (
    <main className="signin">
      <h1>Easel</h1>
      <p>Every deadline and exam from your Canvas courses, including the ones buried in syllabi and announcements, on one calendar.</p>
      {error && <p className="notice" role="alert">{error}</p>}
      {config?.google && (
        <a className="button primary" href="/auth/google">
          Sign in with your {config.domain} Google account
        </a>
      )}
      {config?.dev && (
        <form
          className="dev-login"
          onSubmit={(e) => {
            e.preventDefault();
            api.devLogin(email).then(() => location.assign('/'), (err: Error) => setError(err.message));
          }}
        >
          <label>
            Development sign-in (no password; switched on by EASEL_DEV_LOGIN)
            <input type="email" value={email} onChange={(e) => setEmail(e.target.value)} placeholder={`you@${config.domain}`} required />
          </label>
          <button type="submit">Sign in as this address</button>
        </form>
      )}
      <p className="signin-help">
        <a href="#/help/signin">Help</a>
      </p>
      {config && !config.google && !config.dev && (
        <p className="notice">Sign-in isn't set up yet. Add GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET to the server's environment and restart it.</p>
      )}
    </main>
  );
}

export function Settings({ me, courses, onMe, onCourses }: { me: Me; courses: Course[]; onMe: (me: Me) => void; onCourses: (c: Course[]) => void }) {
  const [error, setError] = useState<string | null>(null);
  // A failure is shown at the top of the page, read out, and brought into view. A lost session is handled by the app.
  const run = (action: Promise<unknown>) =>
    action.then(
      () => setError(null),
      (e) => {
        const text = errorText(e);
        if (!text) return;
        setError(text);
        requestAnimationFrame(() => document.querySelector('.settings .notice')?.scrollIntoView({ block: 'nearest' }));
      },
    );

  return (
    <div className="settings">
      <header className="plain-head">
        <h1>Settings</h1>
        <p>Signed in as {me.email}.</p>
      </header>
      {error && <p className="notice" role="alert">{error}</p>}

      <section>
        <h2>Canvas</h2>
        {me.canvas_connected ? (
          <>
            <p>{me.canvas_error ?? `Connected to ${me.canvas_host}. Easel checks it at least once an hour.`}</p>
            <div className="actions">
              <button onClick={() => confirm('Disconnect Canvas? Easel keeps what it has already read but stops checking for changes.') && run(api.removeCanvas().then(onMe))}>Disconnect Canvas</button>
            </div>
          </>
        ) : (
          <p>Easel reads your courses with a Canvas access token. It is stored encrypted and only used to read.</p>
        )}
        {(!me.canvas_connected || me.canvas_error) && (
          <SecretForm
            label="Canvas access token"
            help={`In Canvas, open Account, then Settings, then "New Access Token". Copy the token and paste it here.`}
            button="Connect Canvas"
            onSubmit={(token) => run(api.connectCanvas(token).then(onMe))}
          />
        )}
      </section>

      {courses.length > 0 && (
        <section>
          <h2>Courses</h2>
          <p>Easel follows the courses that are switched on.</p>
          <ul className="toggles">
            {courses.map((c) => (
              <li key={c.id}>
                <label>
                  <input type="checkbox" checked={c.enabled} onChange={(e) => run(api.setCourseEnabled(c.id, e.target.checked).then(onCourses))} />
                  <span>
                    {c.code} <span className="muted">{c.term ?? ''}</span>
                  </span>
                </label>
              </li>
            ))}
          </ul>
        </section>
      )}

      <section>
        <h2>Your own API key</h2>
        <p>
          {me.has_llm_key
            ? 'Easel reads your documents with your Anthropic API key.'
            : 'Optional. Easel reads documents with its own key unless you add an Anthropic API key here; then your documents are billed to you.'}
        </p>
        {me.has_llm_key ? (
          <div className="actions">
            <button onClick={() => run(api.removeLlmKey().then(onMe))}>Remove my API key</button>
          </div>
        ) : (
          <SecretForm label="Anthropic API key" button="Save API key" onSubmit={(key) => run(api.setLlmKey(key).then(onMe))} />
        )}
      </section>

      <section>
        <h2>Signing out</h2>
        <p>
          You are signed in on {me.sessions} {me.sessions === 1 ? 'device' : 'devices'}. Easel signs you out everywhere after 3 days without use.
        </p>
        <div className="actions">
          <button onClick={() => run(api.logout(false).then(() => location.assign('/')))}>Sign out</button>
          <button onClick={() => run(api.logout(true).then(() => location.assign('/')))}>Sign out everywhere</button>
        </div>
      </section>

      <section>
        <h2>Delete account</h2>
        <p>Removes your account and everything Easel stored for you: courses, documents, dates, your Canvas token and your calendar link.</p>
        <div className="actions">
          <button className="danger" onClick={() => confirm('Delete your Easel account and all its data? This cannot be undone.') && run(api.deleteAccount().then(() => location.assign('/')))}>
            Delete my account
          </button>
        </div>
      </section>

      {me.is_admin && <Admin />}
    </div>
  );
}

/** A field for a secret: never shows a stored value, clears after saving. */
function SecretForm({ label, help, button, onSubmit }: { label: string; help?: string; button: string; onSubmit: (value: string) => Promise<unknown> }) {
  const [value, setValue] = useState('');
  const [busy, setBusy] = useState(false);
  return (
    <form
      className="edit"
      onSubmit={(e) => {
        e.preventDefault();
        setBusy(true);
        onSubmit(value).finally(() => (setBusy(false), setValue('')));
      }}
    >
      <label>
        {label}
        <input type="password" autoComplete="off" value={value} onChange={(e) => setValue(e.target.value)} required />
      </label>
      {help && <p className="muted">{help}</p>}
      <div className="actions">
        <button className="primary" type="submit" disabled={busy}>
          {busy ? 'Checking…' : button}
        </button>
      </div>
    </form>
  );
}

function Admin() {
  const [data, setData] = useState<AdminOverview | null>(null);
  useEffect(() => {
    api.admin().then(setData, () => {});
  }, []);
  if (!data) return null;
  return (
    <section>
      <h2>Administrator</h2>
      <p>
        {data.users.length} {data.users.length === 1 ? 'account' : 'accounts'}; {data.model_calls} documents read by the model so far. Easel's own key has been charged {data.host_input_tokens.toLocaleString()} input and{' '}
        {data.host_output_tokens.toLocaleString()} output tokens since usage started being recorded.
        {data.host_daily_limit != null && (
          <>
            {' '}Today it has been charged {(data.host_tokens_today ?? 0).toLocaleString()} of a daily limit of {data.host_daily_limit.toLocaleString()} tokens
            {(data.host_tokens_today ?? 0) >= data.host_daily_limit ? '; reading with this key has stopped until tomorrow (UTC).' : '.'}
          </>
        )}
      </p>
      <table className="admin">
        <thead>
          <tr>
            <th>Account</th>
            <th>Canvas</th>
            <th>Items</th>
            <th>Dates</th>
            <th>Last check</th>
            <th>Failed reads</th>
            <th>Tokens used</th>
            <th>API key</th>
          </tr>
        </thead>
        <tbody>
          {data.users.map((u) => (
            <tr key={u.email}>
              <td data-label="Account">{u.email}</td>
              <td data-label="Canvas">{u.canvas_error ? 'Token rejected' : u.canvas_connected ? 'Connected' : 'Not connected'}</td>
              <td data-label="Items">{u.sources}</td>
              <td data-label="Dates">{u.events}</td>
              <td data-label="Last check">{u.last_sync ? fmtAgo(u.last_sync) : 'Never'}</td>
              <td data-label="Failed reads">{u.extraction_failures}</td>
              <td data-label="Tokens used">{(u.input_tokens + u.output_tokens).toLocaleString()}</td>
              <td data-label="API key">{u.own_llm_key ? 'Their own' : 'Easel’s'}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </section>
  );
}
