import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { it } from 'node:test';
import { Db } from '../src/db.ts';
import { priceOf, tokenCost } from '../src/llm/pricing.ts';
import { usageSummary } from '../src/server/usage.ts';
import type { Run } from '../src/types.ts';

it('prices tokens by model, with cached input at the cache rate', () => {
  // 1M fresh input, 1M cached, 1M output on a $2 / $0.10 / $10 model.
  assert.equal(tokenCost('gpt-6.2-sol', 2_000_000, 1_000_000, 1_000_000), 2 + 0.1 + 10);
  assert.deepEqual(priceOf('claude-opus-5-5-20261101'), priceOf('claude-opus-5-5'), 'a dated id gets its model\'s price');
  assert.equal(priceOf('claude-opus-5'), priceOf('claude-opus-5'), 'exact id');
  assert.notDeepEqual(priceOf('claude-opus-5-5'), priceOf('claude-opus-5'), 'a longer id is not mistaken for a shorter one');
  assert.equal(tokenCost('some-new-model', 1, 0, 1), null);
  assert.equal(tokenCost(null, 1, 0, 1), null);
});

it('sums cost per provider and per day in the viewer\'s time zone', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'prr-usage-'));
  const db = new Db(dir);
  t.after(() => {
    db.sql.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const job = (pr: number) => db.insertJob({
    repo: 'acme/api', pr_number: pr, pr_title: '', pr_url: '', author: 'alice', head_sha: 'h', base_sha: 'b', since_sha: null,
    mode: 'draft', source: 'request', dry_run: 1, state: 'done', additions: 0, deletions: 0, changed_files: 0,
  }).id;
  const run = (jobId: number, at: string, provider: Run['provider'], model: string | null, usage: Partial<Run> = {}) => {
    db.insertRun({
      job_id: jobId, provider, purpose: 'main', model, ok: 1, fell_back: 0, duration_ms: 1, error: null,
      turns: null, tool_calls: null, input_tokens: null, cached_input_tokens: null, output_tokens: null, cost_usd: null, ...usage,
    });
    db.run('UPDATE runs SET created_at = ? WHERE id = (SELECT MAX(id) FROM runs)', at);
  };

  const a = job(1);
  const b = job(2);
  // 23:30 UTC on the 8th is the 9th at UTC+7.
  run(a, '2026-12-08T23:30:00.000Z', 'codex', 'gpt-6.2-sol', { input_tokens: 2_000_000, cached_input_tokens: 1_000_000, output_tokens: 100_000 });
  run(a, '2026-12-09T02:00:00.000Z', 'claude', 'claude-opus-5-5', { input_tokens: 500_000, cached_input_tokens: 400_000, output_tokens: 10_000, cost_usd: 1.5 });
  run(b, '2026-12-07T05:00:00.000Z', 'codex', 'gpt-6.2-sol', { input_tokens: 1_000_000, cached_input_tokens: 0, output_tokens: 0 });
  run(b, '2026-12-07T06:00:00.000Z', 'codex', 'mystery-model', { input_tokens: 10, output_tokens: 10 });
  run(b, '2026-12-07T07:00:00.000Z', 'codex', 'gpt-6.2-sol'); // stopped before reporting tokens
  run(b, '2026-10-01T07:00:00.000Z', 'codex', 'gpt-6.2-sol', { input_tokens: 1_000_000 }); // outside 7 days

  const now = Date.parse('2026-12-09T10:00:00.000Z');
  const s = usageSummary(db, 7, 7 * 60, now);
  const codex = 2 + 0.1 + 1 + 2; // the 8th/9th run, then 1M fresh input on the 7th
  assert.equal(Math.round(s.total * 1000) / 1000, Math.round((codex + 1.5) * 1000) / 1000, 'Claude uses the CLI\'s own estimate');
  assert.equal(s.reviews, 2);
  assert.equal(s.runs, 5);
  assert.equal(s.noTokens, 1);
  assert.deepEqual(s.unpriced, { runs: 1, models: ['mystery-model'] });
  assert.equal(s.cacheHitRate, 1_400_000 / 3_500_010);
  assert.deepEqual(s.providers.map((p) => p.provider), ['claude', 'codex']);
  assert.equal(s.providers[0].tokens, 510_000);

  assert.equal(s.daily.length, 7);
  assert.equal(s.daily.at(-1)!.date, '2026-12-09');
  assert.equal(Math.round(s.daily.at(-1)!.codex * 100) / 100, 3.1, 'the late UTC run lands on the viewer\'s 9th');
  assert.equal(s.daily.at(-1)!.claude, 1.5);
  assert.equal(s.daily.at(-3)!.codex, 2);
  assert.equal(s.daily[0].claude + s.daily[0].codex, 0, 'quiet days are kept');

  assert.equal(usageSummary(db, 0, 0, now).runs, 6, 'everything');
});
