import { useEffect, useState } from 'react';
import { announce } from './announce.ts';
import { errorText } from './api.ts';

// Help (SRS UI-1) and the first-use walkthrough (SRS UD-1). Both are written
// from one list of screens, so what the walkthrough says and what Help says
// cannot drift apart.

export type Screen = 'dates' | 'review' | 'changes' | 'course' | 'settings';

type Topic = { id: string; title: string; body: string[]; steps?: { title: string; text: string }[] };

export const TOPICS: Topic[] = [
  {
    id: 'signin',
    title: 'Signing in and getting started',
    body: [
      'Sign in with your case.edu Google account. Easel has no password of its own.',
      'The first time you sign in, Easel asks for a Canvas access token. In Canvas, open Account, then Settings, then "New Access Token", copy the token and paste it into Easel\'s Settings. Easel stores it encrypted and only ever reads from Canvas.',
      'Easel then reads your courses, which takes about two minutes. After that it checks Canvas at least once an hour. "Check Canvas now" in the side bar checks straight away.',
    ],
  },
  {
    id: 'dates',
    title: 'Dates',
    body: [
      'Dates shows every deadline and exam Easel found: the due dates your instructors set in Canvas, and the ones they only wrote in a syllabus, an announcement or a file.',
      'Month shows a calendar; List shows the same dates in order, starting from today. On a narrow screen, such as a phone, only the list is shown. Each course has its own colour.',
      'How an item looks tells you where it stands, and each state is also written out: struck through means done or past; a blue outline means graded; a red outline means late or missing; a dashed outline means Easel is unsure and wants you to check it; bold means it changed since you last opened it.',
      'Choose a date to see the exact sentence it came from, in every source that mentions it. From there you can confirm it, say it is not a real date, or edit its title, date or time.',
    ],
    steps: [
      { title: 'Every date in one place', text: 'This calendar has the due dates set in Canvas and the ones Easel found in your syllabi, announcements and files.' },
      { title: 'Colour is the course', text: 'Each course has its own colour here and everywhere else in Easel. Use Month or List to change the view.' },
      { title: 'Check where a date comes from', text: 'Choose any date to see the sentence it was taken from. You can confirm it, correct it, or remove it.' },
      { title: 'Put it in your own calendar', text: 'Below the calendar is a link to subscribe from Apple Calendar, Google Calendar or Outlook.' },
    ],
  },
  {
    id: 'calendar',
    title: 'Your calendar link',
    body: [
      'At the bottom of Dates is a link that calendar apps can subscribe to. Dates you have confirmed, and dates Easel is confident about, appear in your calendar app and stay up to date.',
      'Anyone who has the link can see your dates. If it gets out, use "Replace link": the old link stops working and calendar apps using it need the new one.',
      'Dates Easel is unsure about are left out of the link until you confirm them. A date set in Canvas always stays in, even if another source disagrees with it; its description then says that your sources disagree.',
    ],
  },
  {
    id: 'review',
    title: 'To review',
    body: [
      'To review lists the dates Easel is not sure about: wording like "tentatively" or "subject to change", a document that looks like it is from another term, or two sources that give different dates for the same thing.',
      '"Confirm" keeps the date and adds it to your calendar link. "Not a real date" removes it, and "Undo" on the same row brings it straight back.',
      'Everything you have removed is listed under "Rejected dates" at the bottom of To review, where "Restore" puts a date back. You can also undo a decision from the date\'s own page.',
    ],
    steps: [
      { title: 'Dates Easel is unsure about', text: 'These came from vague wording, an old document, or sources that disagree with each other.' },
      { title: 'You decide', text: '"Confirm" keeps a date and adds it to your calendar link. "Not a real date" removes it. Choose a date first if you want to read its source.' },
    ],
  },
  {
    id: 'changes',
    title: 'What changed',
    body: [
      'What changed lists everything your instructors added, edited or removed in Canvas since Easel first read each course, newest first.',
      'Choose an item to see its current content and, under History, exactly which words changed in each edit. Removed items stay readable here.',
    ],
    steps: [
      { title: 'A log of your courses', text: 'Everything added, edited or removed in Canvas since Easel first read each course is listed here.' },
      { title: 'See exactly what changed', text: 'Choose an item and look under History: added words are highlighted and removed words are struck through.' },
    ],
  },
  {
    id: 'course',
    title: 'Course pages',
    body: [
      'Each course in the side bar opens a list of everything in it: assignments, announcements, files, pages, modules and the syllabus. Use the buttons at the top to choose a kind, or search by title.',
      'Choose an item to read it, see what it links to and what links to it, and look through its history. Files that Canvas hides from the course\'s Files page still appear here if anything links to them.',
    ],
    steps: [
      { title: 'Everything in the course', text: 'Choose a kind of item at the top, or search by title.' },
      { title: 'Read it here', text: 'Choose an item to read it, follow its links, and see how it has changed over time.' },
    ],
  },
  {
    id: 'settings',
    title: 'Settings',
    body: [
      'Canvas: connect or disconnect your Canvas account. If Canvas stops accepting your token, add a new one here.',
      'Courses: switch off a course you do not want Easel to follow.',
      'Your own API key: optional. Easel reads your documents with its own key unless you add one.',
      'Signing out: "Sign out" ends this browser\'s session; "Sign out everywhere" ends every session. Easel signs you out everywhere after 3 days without use.',
      'Delete account: removes your account and everything Easel stored for you.',
    ],
    steps: [
      { title: 'Connect Canvas first', text: 'Paste a Canvas access token here. Easel stores it encrypted and only reads from Canvas.' },
      { title: 'Your account', text: 'This is also where you choose which courses to follow, sign out, or delete your account.' },
    ],
  },
];

const topicFor: Record<Screen, string> = { dates: 'dates', review: 'review', changes: 'changes', course: 'course', settings: 'settings' };
export const helpHref = (view: string) => `#/help/${view in topicFor ? topicFor[view as Screen] : 'signin'}`;

export function Help({ section, signedOut }: { section: string | null; signedOut: boolean }) {
  useEffect(() => {
    const el = section ? document.getElementById(`help-${section}`) : null;
    el?.scrollIntoView({ block: 'start' });
    el?.focus();
  }, [section]);
  return (
    <div className="help">
      <header className="plain-head">
        <h1>Help</h1>
        <p>How each part of Easel works.</p>
        {signedOut && (
          <p>
            <a href="#/">Back to sign-in</a>
          </p>
        )}
      </header>
      <nav aria-label="Help topics">
        <ul className="help-topics">
          {TOPICS.map((t) => (
            <li key={t.id}>
              <a href={`#/help/${t.id}`}>{t.title}</a>
            </li>
          ))}
        </ul>
      </nav>
      {TOPICS.map((t) => (
        <section key={t.id} id={`help-${t.id}`} tabIndex={-1} aria-labelledby={`help-${t.id}-title`}>
          <h2 id={`help-${t.id}-title`}>{t.title}</h2>
          {t.body.map((p, i) => (
            <p key={i}>{p}</p>
          ))}
        </section>
      ))}
    </div>
  );
}

/** The first-use walkthrough for one screen: a short stepped card above the screen's content. */
export function Intro({ screen, onDone }: { screen: Screen; onDone: () => Promise<unknown> }) {
  const topic = TOPICS.find((t) => t.id === topicFor[screen])!;
  const steps = topic.steps!;
  const [i, setI] = useState(0);
  const last = i === steps.length - 1;
  const [problem, setProblem] = useState<string | null>(null);
  // The card goes away when Easel has recorded that it was seen; if that fails it stays, and says why.
  const finish = () =>
    onDone().catch((e) => {
      const text = errorText(e);
      if (text) (setProblem(`Easel couldn't save that: ${text}. Try again.`), announce(`Easel couldn't save that: ${text}. Try again.`));
    });
  return (
    <section className="intro" data-intro={screen} aria-label={`Introduction to ${topic.title}`}>
      <p className="intro-count">
        {topic.title}: step {i + 1} of {steps.length}
      </p>
      <h2>{steps[i].title}</h2>
      <p aria-live="polite">{steps[i].text}</p>
      {problem && <p className="notice">{problem}</p>}
      <div className="actions">
        {i > 0 && <button onClick={() => setI(i - 1)}>Back</button>}
        {last ? (
          <button className="primary" onClick={finish}>Done</button>
        ) : (
          <button className="primary" onClick={() => setI(i + 1)}>Next</button>
        )}
        {!last && <button onClick={finish}>Skip</button>}
        <a href={helpHref(screen)}>More in Help</a>
      </div>
    </section>
  );
}
