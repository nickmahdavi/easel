// A test reporter that writes one JSON record of the run: every test with its outcome, and the totals.
// Used by `npm run test:browser` beside the normal console report; the file is tests/browser/results/summary.json.
type Event = { type: string; data: any };

export default async function* reporter(source: AsyncIterable<Event>) {
  const tests: { file: string; name: string; outcome: 'pass' | 'fail' | 'skipped' | 'todo'; ms: number; reason?: string }[] = [];
  for await (const { type, data } of source) {
    if (type !== 'test:pass' && type !== 'test:fail') continue;
    if (data.nesting !== 0 || data.details?.type === 'suite') continue;
    const file = String(data.file ?? '').split('/').pop() ?? '';
    if (data.name === data.file) continue; // the entry for the file itself
    const outcome = data.skip !== undefined ? 'skipped' : data.todo !== undefined ? 'todo' : type === 'test:pass' ? 'pass' : 'fail';
    const reason = typeof data.skip === 'string' ? data.skip : typeof data.todo === 'string' ? data.todo : type === 'test:fail' ? String(data.details?.error?.cause?.message ?? data.details?.error?.message ?? '').slice(0, 500) : undefined;
    tests.push({ file, name: data.name, outcome, ms: Math.round(data.details?.duration_ms ?? 0), ...(reason ? { reason } : {}) });
  }
  const count = (o: string) => tests.filter((t) => t.outcome === o).length;
  yield JSON.stringify({ ran_at: new Date().toISOString(), totals: { tests: tests.length, pass: count('pass'), fail: count('fail'), skipped: count('skipped'), todo: count('todo') }, tests }, null, 2) + '\n';
}
