// The stages in order, for one user. Used by the server (button and hourly timer) and the CLI.

import type { Canvas } from './canvas.ts';
import { convertAll } from './convert.ts';
import type { Sql } from './db.ts';
import { extractAll } from './extract.ts';
import { reconcile } from './reconcile.ts';
import { sync } from './sync.ts';

export async function runPipeline(sql: Sql, userId: number, canvas: Canvas, onStep: (step: string) => void = () => {}) {
  const synced = await sync(sql, userId, canvas, (line) => {
    if (line.startsWith('- ') && !line.includes('skipping')) onStep(line.slice(2));
  });
  onStep('new files');
  await convertAll(sql, () => {});
  // Reading documents with the model costs money, so new reads only happen here when switched on.
  // Answers already in the shared cache (another student's sync paid for the same document) are always applied.
  onStep('dates in documents');
  await extractAll(sql, userId, { log: () => {}, cachedOnly: process.env.EASEL_AUTO_EXTRACT !== '1' });
  const reconciled = await reconcile(sql, userId);
  return { synced, reconciled };
}
