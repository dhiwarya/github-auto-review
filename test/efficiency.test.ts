import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import { Db } from '../src/db.ts';
import type { GitHub } from '../src/github/client.ts';
import type { PrFile, PrInfo } from '../src/github/prs.ts';
import { CODEX_MAX_INPUT_CHARS, InputTooLarge, inputTooLarge, tooLarge } from '../src/llm/agents.ts';
import { Router } from '../src/llm/router.ts';
import { Poller } from '../src/jobs/poller.ts';
import { verifyPrompt } from '../src/review/context.ts';
import { consistencyInstructions, fixCheckInstructions, mainInstructions, recheckInstructions, securityInstructions, strictInstructions, verifyInstructions } from '../src/review/prompts.ts';
import { relatedSection } from '../src/review/related.ts';
import { SettingsStore } from '../src/settings.ts';
import { setRepo } from './helpers.ts';

describe('the review instructions', () => {
  it('keeps findings and summaries short and leaves unchanged copies outside the PR scope', () => {
    const main = mainInstructions('me', 5);
    const consistency = consistencyInstructions('me');
    const security = securityInstructions('me');
    const fix = fixCheckInstructions('me');
    const recheck = recheckInstructions('me');
    for (const text of [main, consistency, security, fix, recheck, verifyInstructions()]) {
      assert.match(text, /Content the PR copies unchanged from elsewhere in the repository or from the base branch .* a problem in it is outside the PR's job unless the PR makes it wrong\./);
    }
    for (const text of [main, consistency, security]) {
      assert.match(text, /title: a short title, at most 10 words/);
      assert.match(text, /problem: at most two short sentences: what goes wrong and under which inputs or conditions/);
      assert.match(text, /suggestion: one sentence: the fix/);
      assert.match(text, /summary: 1 or 2 sentences/);
    }
    for (const text of [fix, recheck]) {
      assert.match(text, /reason: one sentence addressed to the author/);
      assert.match(text, /summary: one sentence for the author/);
    }
    assert.match(fix, /problem in one sentence; suggestion in one sentence/);
    for (const text of [main, consistency, security, fix, recheck]) assert.match(text, /Never restate findings in the summary/);
  });

  it('rate confidence from reading and name a specific test for the author when it matters', () => {
    const all = [
      mainInstructions('me', 5),
      mainInstructions('me', 5, { requirements: true }),
      consistencyInstructions('me'),
      consistencyInstructions('me', { docsOnly: true }),
      consistencyInstructions('me', { requirements: false }),
      securityInstructions('me'),
      fixCheckInstructions('me'),
      recheckInstructions('me'),
    ];
    for (const text of all) {
      assert.match(text, /You never run code, tests or builds, and nobody expects you to\. That alone is never a reason for medium or low, and never a reason in review_confidence\.reason\./);
      assert.match(text, /add one sentence to the summary naming the exact test or command for the author to run/);
    }
    assert.match(verifyInstructions(), /uncertain: you can't tell without running the code or information you don't have\./);
  });

  it('ask every pass to batch its reads, without reading less', () => {
    const all = [
      mainInstructions('me', 5),
      consistencyInstructions('me'),
      consistencyInstructions('me', { requirements: false }),
      securityInstructions('me'),
      fixCheckInstructions('me'),
      recheckInstructions('me'),
      verifyInstructions(),
      strictInstructions('main', 'me', 5),
    ];
    for (const text of all) {
      assert.match(text, /## Reading efficiently/);
      assert.match(text, /This is about batching, not about reading less/);
    }
  });

  it('make the consistency review check the documents themselves only in a docs-only repo', () => {
    assert.match(consistencyInstructions('me', { docsOnly: true }), /This repository holds documentation only/);
    assert.doesNotMatch(consistencyInstructions('me', { docsOnly: true }), /Code correctness and security are reviewed separately/);
    assert.doesNotMatch(consistencyInstructions('me'), /holds documentation only/);
    assert.match(consistencyInstructions('me'), /Code correctness and security are reviewed separately/);
  });
});

describe('a review input too large for the model', () => {
  it('is caught before Codex runs, and only for Codex', () => {
    assert.ok(inputTooLarge('codex', CODEX_MAX_INPUT_CHARS + 1) instanceof InputTooLarge);
    assert.equal(inputTooLarge('codex', CODEX_MAX_INPUT_CHARS), null);
    assert.equal(inputTooLarge('claude', 5_000_000), null, "Claude's limit is in tokens; it reports its own");
    assert.match(inputTooLarge('codex', 1_295_934)!.message, /1,295,934 characters, over Codex's limit of 1,048,576/);
    assert.ok(tooLarge('codex', '{"input_error_code":"input_too_large","max_chars":1048576,"actual_chars":1295934}') instanceof InputTooLarge, 'what the CLI reports is the same failure');
  });

  it('never starts a run', async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'prr-toolarge-'));
    const db = new Db(dir);
    t.after(() => {
      db.sql.close();
      fs.rmSync(dir, { recursive: true, force: true });
    });
    const cfg = new SettingsStore(db);
    setRepo(cfg, 'a/b');
    const job = db.insertJob({
      repo: 'a/b', pr_number: 1, pr_title: 't', pr_url: '', author: 'x', head_sha: 'h', base_sha: 'b', since_sha: null,
      mode: 'draft', source: 'manual', dry_run: 1, state: 'queued', additions: 0, deletions: 0, changed_files: 0,
    });
    const task = { cwd: dir, workDir: dir, instructions: 'rules', prompt: 'x'.repeat(CODEX_MAX_INPUT_CHARS), schema: { type: 'object' }, timeoutMs: 1000 };
    await assert.rejects(new Router(db, cfg).run(job.id, 'main', task), InputTooLarge);
    assert.deepEqual(db.runs(job.id), [], 'no CLI was started');
  });
});

describe('the double-check', () => {
  const file = (filename: string, patch: string): PrFile => ({ filename, status: 'modified', additions: 1, deletions: 0, patch });
  const ctx = {
    pr: { title: 'Add mul', body: 'Multiplies.' } as PrInfo,
    prFiles: [file('a.js', '@@ -1 +1 @@\n+A'), file('b.js', '@@ -1 +1 @@\n+B'), file('c.js', '@@ -1 +1 @@\n+C')],
    reviewFiles: [file('a.js', '@@ -1 +1 @@\n+A'), file('b.js', '@@ -1 +1 @@\n+B'), file('c.js', '@@ -1 +1 @@\n+C')],
  };

  it('gets the PR, the list of its files and the diff of the files with findings only', () => {
    const prompt = verifyPrompt(ctx, ['b.js', 'b.js', ''], '### Finding id 0');
    assert.match(prompt, /Title: Add mul\n\nMultiplies\./);
    assert.match(prompt, /## Files this PR changes \(3\)\na\.js\nb\.js\nc\.js/);
    assert.match(prompt, /diff --git a\/b\.js b\/b\.js\n@@ -1 \+1 @@\n\+B/);
    assert.doesNotMatch(prompt, /diff --git a\/a\.js|diff --git a\/c\.js/);
    assert.match(prompt, /read whatever you need to decide/);
    assert.match(prompt, /## Findings to check\n\n### Finding id 0$/);
  });

  it('cuts one very long file and says where to read the rest', () => {
    const big = { ...ctx, reviewFiles: [file('big.js', `@@ -1 +1 @@\n${'+x\n'.repeat(40_000)}`)] };
    const prompt = verifyPrompt(big, ['big.js'], '');
    assert.ok(prompt.length < 70_000);
    assert.match(prompt, /…\[cut: read the rest of big\.js in the checkout\]/);
  });
});

describe('other open PRs in the consistency review', () => {
  it('name at most 15 shared files each, and count the rest', () => {
    const files = Array.from({ length: 40 }, (_, i) => `src/f${i}.ts`);
    const text = relatedSection([{ pr: { number: 8, title: 'Big', url: 'u', author: 'bob', draft: false, updatedAt: new Date().toISOString() }, staleDays: null, files, patch: '--- src/f0.ts' }]);
    assert.match(text, /Shared files \(40\): src\/f0\.ts, .*src\/f14\.ts and 25 more\n--- src\/f0\.ts/);
    assert.doesNotMatch(text, /src\/f15\.ts/);
  });
});

describe('starting reviews', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'prr-settle-'));
  const db = new Db(dir);
  const cfg = new SettingsStore(db);
  setRepo(cfg, 'acme/api', { dryRun: false, mode: 'publish' });
  const cancelled: number[] = [];
  const worker = { cancel: (id: number) => void (cancelled.push(id), db.setState(id, 'cancelled', { skip_reason: 'obsolete' })) };
  const poller = new Poller({ me: 'me' } as unknown as GitHub, cfg, db, worker as never, { syncOnce: async () => {} } as never, {} as never);
  const pr = (number: number, headSha: string): PrInfo => ({
    repo: 'acme/api', number, title: 't', body: '', url: 'u', author: 'author', draft: false, state: 'open', headSha, baseSha: 'b',
    headRef: 'f', baseRef: 'main', additions: 1, deletions: 0, changedFiles: 1, requestedReviewers: ['me'], labels: [],
  });
  after(() => {
    db.sql.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('waits for the PR to go quiet, and a newer push replaces the waiting review', () => {
    const first = poller.enqueue(pr(1, 'a'.repeat(40)), 'request');
    const wait = Date.parse(first.next_attempt_at!) - Date.now();
    assert.ok(wait > 170_000 && wait <= 180_000, `waits about 3 minutes, got ${wait}ms`);
    assert.match(first.step ?? '', /no new commits for 3 min/);
    const second = poller.enqueue(pr(1, 'b'.repeat(40)), 'request');
    assert.deepEqual(cancelled, [first.id], 'the older one never ran');
    assert.ok(second.next_attempt_at);
  });

  it('starts at once when you ask from the dashboard', () => {
    assert.equal(poller.enqueue(pr(2, 'c'.repeat(40)), 'manual').next_attempt_at, null);
  });

  it('stops GitHub from starting more than the daily number for one PR, and says so', () => {
    setRepo(cfg, 'acme/api', { dryRun: false, mode: 'publish' });
    cfg.update({ ...cfg.all, schedule: { ...cfg.all.schedule, maxReviewsPerPrPerDay: 2 } });
    for (const sha of ['d', 'e']) db.setState(poller.enqueue(pr(3, sha.repeat(40)), 'request').id, 'done');
    const third = poller.enqueue(pr(3, 'f'.repeat(40)), 'request');
    assert.equal(third.state, 'skipped');
    assert.match(third.skip_reason ?? '', /reviewed 2 times in the last 24 hours \(the limit is 2\)/);
    assert.equal(poller.enqueue(pr(3, 'g'.repeat(40)), 'manual').state, 'queued', 'you can always start one');
  });
});
