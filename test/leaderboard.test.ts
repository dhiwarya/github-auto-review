import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { it } from 'node:test';
import { Db } from '../src/db.ts';
import { leaderboard } from '../src/server/leaderboard.ts';
import type { JobState, Run } from '../src/types.ts';

it('totals model usage per author and repo across all review states', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'prr-leaderboard-'));
  const db = new Db(dir);
  t.after(() => {
    db.sql.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const addJob = (author: string, pr: number, state: JobState) => db.insertJob({
    repo: 'acme/api', pr_number: pr, pr_title: '', pr_url: '', author, head_sha: 'h', base_sha: 'b', since_sha: null,
    mode: 'draft', source: 'request', dry_run: 1, state, additions: 0, deletions: 0, changed_files: 0,
  }).id;

  const addRun = (jobId: number, provider: Run['provider'],
    usage: Partial<Pick<Run, 'input_tokens' | 'cached_input_tokens' | 'output_tokens' | 'cost_usd'>> = {},
  ) => db.insertRun({
    job_id: jobId, provider, purpose: 'main', model: null, ok: 1, fell_back: 0, duration_ms: 1, error: null,
    turns: null, tool_calls: null, input_tokens: null, cached_input_tokens: null, output_tokens: null, cost_usd: null,
    ...usage,
  });

  const done = addJob('alice', 1, 'done');
  addJob('alice', 2, 'done');
  const failed = addJob('alice', 3, 'failed');
  const cancelled = addJob('bob', 4, 'cancelled');
  const noReportedTokens = addJob('bob', 5, 'failed');
  addRun(done, 'claude', { input_tokens: 100, cached_input_tokens: 60, output_tokens: 20, cost_usd: 0.25 });
  addRun(done, 'codex', { input_tokens: 40 });
  addRun(failed, 'claude', { output_tokens: 20, cost_usd: 0.125 });
  addRun(cancelled, 'codex', { input_tokens: 60, output_tokens: 10 });
  addRun(noReportedTokens, 'codex');

  assert.deepEqual(leaderboard(db, 'authors').rows, [
    {
      key: 'alice', prs: 2, reviews: 2, tokens: 180,
      clean_rate: 1, findings_per_pr: 0, blockers: 0, security: 0, requirement: 0, keep_rate: null,
    },
    {
      key: 'bob', prs: 0, reviews: 0, tokens: 70,
      clean_rate: null, findings_per_pr: null, blockers: 0, security: 0, requirement: 0, keep_rate: null,
    },
  ]);
  assert.deepEqual(leaderboard(db, 'repos').rows, [
    {
      key: 'acme/api', prs: 2, reviews: 2, tokens: 250,
      clean_rate: 1, findings_per_pr: 0, blockers: 0, security: 0, requirement: 0, keep_rate: null,
    },
  ]);
});
