/**
 * qulib_score_decisions must not spend the process-wide cumulative LLM budget on calls that never
 * reach an LLM: invalid (relative) paths and deterministic scoring only pass the per-minute
 * request throttle. The cumulative ceiling is charged once the LLM refinement is confirmed.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { RateLimiter, getJudgeRateLimiter, resetJudgeRateLimiter } from '../rate-limit.js';
import { handleScoreDecisions } from '../index.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const FORKS_FIXTURE = join(__dirname, '..', '..', '..', 'core', 'fixtures', 'forks.jsonl');

async function withEnv(vars: Record<string, string | undefined>, fn: () => Promise<void>): Promise<void> {
  const saved: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(vars)) {
    saved[k] = process.env[k];
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  resetJudgeRateLimiter();
  try {
    await fn();
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    resetJudgeRateLimiter();
  }
}

test('relative forksPath calls do not consume cumulative LLM units', async () => {
  await withEnv({ QULIB_JUDGE_MAX_CALLS_PER_MIN: '0', ANTHROPIC_API_KEY: undefined }, async () => {
    for (let i = 0; i < 25; i++) {
      const res = await handleScoreDecisions({ forksPath: 'relative/forks.jsonl' });
      assert.match(res.content[0].text, /QULIB_INPUT_INVALID/);
    }
    assert.equal(getJudgeRateLimiter().cumulativeConsumed, 0);
  });
});

test('deterministic score_decisions calls do not consume cumulative LLM units', async () => {
  await withEnv(
    {
      QULIB_JUDGE_MAX_CALLS_PER_MIN: '0',
      ANTHROPIC_API_KEY: undefined,
      QULIB_FORKS_ALLOWED_ROOT: dirname(FORKS_FIXTURE),
    },
    async () => {
      const res = await handleScoreDecisions({ forksPath: FORKS_FIXTURE });
      assert.doesNotMatch(res.content[0].text, /"error"/);
      assert.equal(getJudgeRateLimiter().cumulativeConsumed, 0);
    }
  );
});

test('the early request throttle still applies to score_decisions', async () => {
  await withEnv({ QULIB_JUDGE_MAX_CALLS_PER_MIN: '2', ANTHROPIC_API_KEY: undefined }, async () => {
    await handleScoreDecisions({ forksPath: 'relative/a.jsonl' });
    await handleScoreDecisions({ forksPath: 'relative/b.jsonl' });
    const third = await handleScoreDecisions({ forksPath: 'relative/c.jsonl' });
    assert.match(third.content[0].text, /QULIB_RATE_LIMITED/);
    assert.equal(getJudgeRateLimiter().cumulativeConsumed, 0);
  });
});

test('RateLimiter: cumulativeUnits separates window throttling from cumulative cost', () => {
  const limiter = new RateLimiter({ maxCallsPerMinute: 10, maxCumulativeUnits: 5, now: () => 1_000 });
  // Throttle-only charges do not touch the cumulative ceiling.
  for (let i = 0; i < 5; i++) {
    assert.equal(limiter.tryConsume('s', 1, { cumulativeUnits: 0 }).allowed, true);
  }
  assert.equal(limiter.cumulativeConsumed, 0);
  // A confirmed LLM batch charges its projected units against the ceiling, all-or-nothing.
  assert.equal(limiter.tryConsume('s', 1, { cumulativeUnits: 4 }).allowed, true);
  assert.equal(limiter.cumulativeConsumed, 4);
  const over = limiter.tryConsume('s', 1, { cumulativeUnits: 2 });
  assert.equal(over.allowed, false);
  assert.equal(over.cumulativeExhausted, true);
  assert.equal(limiter.cumulativeConsumed, 4);
});
