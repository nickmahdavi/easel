import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { connectedState, STUDENT_A, suite } from './helpers.ts';

const ctx = suite();

test('failed scheduled starts do not starve a healthy Canvas account', async () => {
  await connectedState(ctx);
  const [healthy] = await ctx.sql`SELECT id FROM users WHERE email = ${STUDENT_A}`;
  await ctx.sql`UPDATE sync_runs SET started_at = now() - interval '1 hour' WHERE user_id = ${healthy.id}`;
  const [before] = await ctx.sql`SELECT max(id) AS id FROM sync_runs WHERE user_id = ${healthy.id}`;

  // These accounts fail before the pipeline can write a sync run.
  for (let index = 0; index < 3; index++) {
    await ctx.sql`INSERT INTO users (email, canvas_token_enc)
      VALUES (${'blocked' + index + '@case.edu'}, 'invalid-token')`;
  }

  await ctx.restartServer({ EASEL_SYNC_MINUTES: '0.025' });
  try {
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline) {
      const [run] = await ctx.sql`SELECT id FROM sync_runs
        WHERE user_id = ${healthy.id} AND id > ${before.id} AND finished_at IS NOT NULL`;
      if (run) return;
      await delay(50);
    }
    assert.fail('the healthy account never completed a scheduled sync');
  } finally {
    await ctx.restartServer();
  }
});
