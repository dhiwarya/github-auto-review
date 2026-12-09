import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import { ContextStore } from '../src/context/store.ts';
import { Db } from '../src/db.ts';
import { RepoCache } from '../src/git/mirror.ts';
import type { GitHub } from '../src/github/client.ts';
import { isOwnComment } from '../src/github/publish.ts';
import type { Router, RouterTask } from '../src/llm/router.ts';
import { fullReviewReason, ReviewPipeline } from '../src/review/pipeline.ts';
import { consistencyInstructions, mainInstructions, strictInstructions } from '../src/review/prompts.ts';
import { relatedAlerts, type RelatedCandidate } from '../src/review/related.ts';
import { SettingsStore } from '../src/settings.ts';
import { setRepo } from './helpers.ts';
import type { Evidence, RelatedPr } from '../src/types.ts';

const daysAgo = (d: number) => new Date(Date.now() - d * 86_400_000).toISOString();
const exec = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=Tester', '-c', 'init.defaultBranch=main', ...args], { cwd, encoding: 'utf8' }).trim();

// Two local repositories standing in for GitHub. The code repo has PR 7 (under review),
// PR 8 and PR 9 (both also change app.js) and PR 10 (changes something else). The docs
// repo has one page.
function makeRemotes(root: string) {
  const work = path.join(root, 'work');
  const remote = path.join(root, 'api.git');
  fs.mkdirSync(work);
  const git = (...args: string[]) => exec(work, ...args);
  git('init', '-q');
  fs.writeFileSync(path.join(work, 'app.js'), 'export const add = (a, b) => a + b;\n');
  fs.writeFileSync(path.join(work, 'other.js'), 'export const y = 1;\n');
  git('add', '.');
  git('commit', '-qm', 'Add app');
  const base = git('rev-parse', 'HEAD');
  const branch = (name: string, file: string, line: string) => {
    git('checkout', '-q', '-b', name, 'main');
    fs.appendFileSync(path.join(work, file), line);
    git('commit', '-qam', name);
    return git('rev-parse', 'HEAD');
  };
  const head = branch('pr7', 'app.js', 'export const mul = (a, b) => a * b;\n');
  branch('pr8', 'app.js', 'export const div = (a, b) => a / b;\n');
  branch('pr9', 'app.js', 'export const pow = (a, b) => a ** b;\n');
  branch('pr10', 'other.js', 'export const z = 2;\n');
  // Follow-ups to PR 7: a small fix, and a big new change.
  const onTop = (name: string, file: string, text: string) => {
    git('checkout', '-q', '-b', name, 'pr7');
    fs.appendFileSync(path.join(work, file), text);
    git('add', '.');
    git('commit', '-qm', name);
    return git('rev-parse', 'HEAD');
  };
  const fixed = onTop('pr11', 'app.js', 'export const safeDiv = (a, b) => (b === 0 ? null : a / b);\n');
  const grown = onTop('pr12', 'big.js', Array.from({ length: 450 }, (_, i) => `export const v${i} = ${i};\n`).join(''));
  execFileSync('git', ['init', '-q', '--bare', remote]);
  git('push', '-q', remote, 'main:refs/heads/main', 'pr7:refs/pull/7/head', 'pr8:refs/pull/8/head', 'pr9:refs/pull/9/head', 'pr10:refs/pull/10/head', 'pr11:refs/pull/11/head', 'pr12:refs/pull/12/head');

  const docsWork = path.join(root, 'docs-work');
  const docsRemote = path.join(root, 'handbook.git');
  fs.mkdirSync(docsWork);
  exec(docsWork, 'init', '-q');
  fs.writeFileSync(path.join(docsWork, 'guide.md'), 'The app can add numbers.\n');
  fs.writeFileSync(path.join(docsWork, 'multiply.md'), '# Multiplying\nThe mul export multiplies two numbers. See the [guide](guide.md).\n');
  exec(docsWork, 'add', '.');
  exec(docsWork, 'commit', '-qm', 'Guide');
  execFileSync('git', ['init', '-q', '--bare', docsRemote]);
  exec(docsWork, 'push', '-q', docsRemote, 'main:refs/heads/main');
  execFileSync('git', ['--git-dir', docsRemote, 'symbolic-ref', 'HEAD', 'refs/heads/main']);
  return { remote, docsRemote, base, head, fixed, grown };
}

function fakeGitHub(base: string, head: string, size = { additions: 1, deletions: 0 }, extraFiles: unknown[] = []) {
  const pr = (number: number, title: string, updated: string) => ({ number, title, html_url: `https://github.com/acme/api/pull/${number}`, user: { login: 'someone' }, draft: false, updated_at: updated });
  return {
    me: 'me',
    token: 't',
    rateLimits: new Map(),
    octokit: {
      paginate: async (fn: (p: unknown) => Promise<{ data: unknown[] }>, params: unknown) => (await fn(params)).data,
      graphql: async () => {
        throw new Error('no graphql here');
      },
      rest: {
        pulls: {
          get: async () => ({
            data: {
              title: 'Add mul', body: '', html_url: 'https://github.com/acme/api/pull/7', user: { login: 'author' }, draft: false, state: 'open',
              head: { sha: head, ref: 'pr7' }, base: { sha: base, ref: 'main', repo: { full_name: 'acme/api' } },
              ...size, changed_files: 1, labels: [], requested_reviewers: [{ login: 'me' }],
            },
          }),
          listFiles: async () => ({ data: [{ filename: 'app.js', status: 'modified', additions: 1, deletions: 0, patch: '@@ -1 +1,2 @@\n export const add = (a, b) => a + b;\n+export const mul = (a, b) => a * b;' }, ...extraFiles] }),
          listReviewComments: async () => ({ data: [] }),
          list: async () => ({ data: [pr(7, 'Add mul', daysAgo(0)), pr(8, 'Add div', daysAgo(2.5)), pr(9, 'Add pow', daysAgo(90.5)), pr(10, 'Other', daysAgo(1.5))] }),
        },
        issues: { listComments: async () => ({ data: [{ user: { login: 'author' }, body: 'Guarded the division.', created_at: daysAgo(0) }] }) },
      },
    },
  } as unknown as GitHub;
}

const review = (over: Record<string, unknown> = {}) => ({
  summary: 'Fine.',
  spec_alignment: { status: 'not_checked', notes: '' },
  findings: [],
  questions_for_author: [],
  resolved_previous_ids: [],
  review_confidence: { level: 'high', reason: 'Read it all.' },
  ...over,
});

describe('choosing the reviews', { skip: process.platform === 'win32' && 'uses POSIX paths in the stand-in remotes' }, () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'prr-reviews-'));
  const { remote, docsRemote, base, head, fixed, grown } = makeRemotes(root);
  // A fresh database for each test; the repo copies are shared.
  const dbs: Db[] = [];
  const fresh = (name: string) => {
    fs.mkdirSync(path.join(root, name));
    const db = new Db(path.join(root, name));
    dbs.push(db);
    const cfg = new SettingsStore(db);
    setRepo(cfg, 'acme/api', { docs: { paths: ['docs/'], docsRepo: 'acme/handbook', notes: 'The guide is hand-written.' } });
    return { db, cfg };
  };
  const cache = new RepoCache(path.join(root, 'cache'), null, (repo) => (repo === 'acme/handbook' ? docsRemote : remote));
  after(() => {
    for (const db of dbs) db.sql.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  const job = (db: Db, reviews: string) =>
    db.insertJob({
      repo: 'acme/api', pr_number: 7, pr_title: 'Add mul', pr_url: 'https://github.com/acme/api/pull/7', author: 'author', head_sha: head,
      base_sha: base, since_sha: null, reviews, mode: 'publish', source: 'manual', dry_run: 1, state: 'queued', additions: 1, deletions: 0, changed_files: 1,
    });

  // A router that records each run and answers from a table.
  function fakeRouter(answers: Record<string, unknown>) {
    const runs: { purpose: string; prompt: string; instructions: string; sawDocs: boolean }[] = [];
    const router = {
      run: async (_jobId: number, purpose: string, task: RouterTask) => {
        runs.push({ purpose, prompt: task.prompt, instructions: task.instructions, sawDocs: fs.existsSync(path.join(task.cwd, '.external-docs/handbook/guide.md')) });
        return { provider: 'codex' as const, model: 'gpt-6.1-sol', output: answers[purpose] };
      },
    } as unknown as Router;
    return { router, runs };
  }

  it('runs only the chosen reviews, with the docs repo and other PRs for consistency', async () => {
    const { db, cfg } = fresh('one');
    const { router, runs } = fakeRouter({
      security: review(),
      consistency: review({
        summary: 'Matches, but the guide is stale.',
        spec_alignment: { status: 'no_spec', notes: '' },
        findings: [{ category: 'design', severity: 'minor', confidence: 'high', file: '.external-docs/handbook/guide.md', line: 1, title: 'Guide omits multiplying', evidence: 'The app can add numbers.', problem: 'The guide lists only adding.', suggestion: 'Mention multiplying.' }],
        related_prs: [
          { number: 8, relation: 'overlap', note: 'Both add an export to app.js.', confidence: 'high' },
          { number: 9, relation: 'conflict', note: 'Also adds an export.', confidence: 'high' },
          { number: 10, relation: 'duplicate', note: 'Made up.', confidence: 'high' },
        ],
      }),
    });
    const j = job(db, 'security,consistency');
    await new ReviewPipeline(fakeGitHub(base, head), cfg, db, router, cache).run(j, new AbortController().signal);

    assert.deepEqual(runs.map((r) => r.purpose).sort(), ['consistency', 'security'], 'no code review, no double-check');
    const consistency = runs.find((r) => r.purpose === 'consistency')!;
    assert.ok(consistency.sawDocs, 'the docs repo was checked out inside the PR checkout');
    assert.match(consistency.prompt, /In this repository: `docs\/`\./);
    assert.match(consistency.prompt, /docs repository acme\/handbook is checked out read-only at `\.external-docs\/handbook\/`/);
    assert.match(consistency.prompt, /The guide is hand-written\./);
    assert.match(consistency.prompt, /### #8: Add div/);
    assert.match(consistency.prompt, /### #9: Add pow \(@someone, last activity 90 day\(s\) ago, UNMAINTAINED\)/);
    assert.doesNotMatch(consistency.prompt, /#10/, 'a PR that shares no file is not shown');
    assert.doesNotMatch(runs.find((r) => r.purpose === 'security')!.prompt, /Where the docs are|Other open pull requests/);

    const done = db.job(j.id)!;
    assert.equal(done.state, 'done');
    assert.equal(done.spec_status, 'no_spec');
    assert.equal(done.confidence, 'low');
    assert.match(done.confidence_notes ?? '', /No code review ran/);
    const related = JSON.parse(done.related_prs ?? '[]') as RelatedPr[];
    assert.deepEqual(related.map((r) => [r.number, r.relation, r.confidence, r.staleDays]), [[8, 'overlap', 'high', null], [9, 'conflict', 'low', 90]], 'unmaintained means low; unknown PRs are dropped');

    const [finding] = db.findings(j.id);
    assert.equal(finding.category, 'requirement', 'consistency findings are requirement or docs');
    assert.equal(finding.status, 'summary', 'a page outside the PR can only go in the summary');
    assert.match(done.review_body ?? '', /\*\*Heads up\*\*\n\n- #8 \(likely overlap\): Both add an export to app\.js\.\n- #9 \(conflict; no activity for 90 days\): Also adds an export\./);
    assert.match(done.review_body ?? '', /<sub>Security and consistency review of `[0-9a-f]{7}`/);
    assert.doesNotMatch(done.review_body ?? '', /Auto Reviewer/);

    const evidence = db.evidence(j.id) as Evidence;
    assert.deepEqual(evidence.docs, { paths: ['docs/'], repo: 'acme/handbook' });
    assert.deepEqual(evidence.otherPrs?.map((p) => p.number), [8, 9]);
    assert.equal(fs.readdirSync(path.join(os.tmpdir(), 'auto-reviewer')).some((d) => d.startsWith(`acme-api-${head.slice(0, 7)}`)), false, 'the checkout is gone');
  });

  it('keeps related PRs out of the code and security reviews, and out of confidence', async () => {
    const { db, cfg } = fresh('two');
    const { router, runs } = fakeRouter({ main: review(), security: review() });
    const j = job(db, 'code,security');
    await new ReviewPipeline(fakeGitHub(base, head), cfg, db, router, cache).run(j, new AbortController().signal);
    assert.deepEqual(runs.map((r) => r.purpose).sort(), ['main', 'security']);
    assert.ok(!runs.some((r) => r.sawDocs), 'the docs repo is only fetched for the consistency review');
    const done = db.job(j.id)!;
    assert.equal(done.confidence, 'medium');
    assert.match(done.confidence_notes ?? '', /No consistency review ran/);
    assert.equal(done.related_prs, null);
    assert.match(runs.find((r) => r.purpose === 'main')!.instructions, /never use the categories "requirement" or "docs"/);
  });

  it('gives a docs-only repo one review that also checks the documents, without lowering confidence for the others', async () => {
    const { db, cfg } = fresh('docsonly');
    const settings = setRepo(cfg, 'acme/api', { docsOnly: true, reviews: { code: true, security: true, consistency: false } });
    assert.deepEqual(settings.reviews, ['consistency'], 'docs-only overrides the ticked reviews');
    const { router, runs } = fakeRouter({ consistency: review({ spec_alignment: { status: 'no_spec', notes: '' } }) });
    const j = job(db, settings.reviews.join(','));
    await new ReviewPipeline(fakeGitHub(base, head), cfg, db, router, cache).run(j, new AbortController().signal);

    assert.deepEqual(runs.map((r) => r.purpose), ['consistency']);
    assert.match(runs[0].instructions, /This repository holds documentation only, so this is the only review the PR gets/);
    const done = db.job(j.id)!;
    assert.equal(done.state, 'done');
    assert.doesNotMatch(done.confidence_notes ?? '', /No code review ran|No security review ran/);
  });

  it('looks the change up in the repo context and gives it to the reviews that judge behavior', async () => {
    const { db, cfg } = fresh('ctx');
    setRepo(cfg, 'acme/api', { context: { id: 'ctx00001', sources: [{ repo: 'acme/handbook', path: '' }], notes: 'Amounts are in cents.' } });
    const { router, runs } = fakeRouter({ main: review(), security: review() });
    const j = job(db, 'code,security');
    const context = new ContextStore(db);
    await new ReviewPipeline(fakeGitHub(base, head), cfg, db, router, cache, context).run(j, new AbortController().signal);

    assert.equal(runs.length, 2);
    // The security review reads the code; the project's design notes aren't sent to it.
    const security = runs.find((r) => r.purpose === 'security')!;
    assert.doesNotMatch(security.prompt, /## Project context/);
    assert.match(security.prompt, /diff --git/);
    for (const run of runs.filter((r) => r.purpose !== 'security')) {
      assert.match(run.prompt, /## Project context/);
      assert.match(run.prompt, /2 documents, from acme\/handbook@[0-9a-f]{7}/);
      assert.match(run.prompt, /From the repository's reviewer: Amounts are in cents\./);
      assert.match(run.prompt, /#### acme\/handbook: multiply\.md — Multiplying\nThe mul export multiplies two numbers\./);
      assert.match(run.prompt, /#### acme\/handbook: guide\.md — guide \(linked with "Multiplying"\)\nThe app can add numbers\./);
    }
    const evidence = db.evidence(j.id) as Evidence;
    assert.equal(evidence.context?.docs, 2);
    assert.deepEqual(evidence.context?.hits.map((h) => [h.path, h.how]), [['multiply.md', 'matched'], ['guide.md', 'linked']]);
    assert.ok(evidence.context?.terms.includes('mul'));
    assert.ok(db.events(j.id).some((e) => /Project context: 2 section\(s\) from 2 document\(s\), out of 2 in the baseline/.test(e.message)));
    assert.deepEqual(context.status('ctx00001').sources.map((s) => s.name), ['acme/handbook']);
  });

  it('reviews without the context when its repository cannot be read', async () => {
    const { db, cfg } = fresh('ctxbroken');
    setRepo(cfg, 'acme/api', { context: { id: 'ctx00002', sources: [{ repo: 'acme/missing', path: '' }], notes: '' } });
    const broken = new RepoCache(path.join(root, 'cache-broken'), null, (repo) => (repo === 'acme/missing' ? path.join(root, 'nope.git') : remote));
    const { router, runs } = fakeRouter({ main: review(), security: review() });
    const j = job(db, 'code,security');
    await new ReviewPipeline(fakeGitHub(base, head), cfg, db, router, broken, new ContextStore(db)).run(j, new AbortController().signal);
    assert.equal(db.job(j.id)!.state, 'done');
    assert.doesNotMatch(runs[0].prompt, /## Project context/);
    assert.ok(db.events(j.id).some((e) => e.level === 'warn' && /project context couldn't be refreshed/.test(e.message)));
  });

  // PR 11 was reviewed at `head` with one major finding; the author then pushed a fix.
  const followUp = (db: Db, number: number, newHead: string) => {
    const first = db.insertJob({
      repo: 'acme/api', pr_number: number, pr_title: 'Add mul', pr_url: 'u', author: 'author', head_sha: head, base_sha: base, since_sha: null,
      reviews: 'code,security,consistency', mode: 'publish', source: 'manual', dry_run: 1, state: 'queued', additions: 1, deletions: 0, changed_files: 1,
    });
    db.setState(first.id, 'done', { review_state: 'DRY_RUN', spec_status: 'aligned' });
    const earlier = db.insertFinding({
      job_id: first.id, pass: 'main', model: 'codex', model_id: 'm', category: 'bug', severity: 'major', original_severity: 'major', confidence: 'high',
      file: 'app.js', line: 2, title: 'Dividing by zero', evidence: 'export const mul = (a, b) => a * b;', problem: 'Nothing handles b = 0.', suggestion: 'Return null for 0.',
      verification: 'confirmed', verified_by: 'codex', verify_reason: null, status: 'inline', drop_reason: null, comment_id: null, outcome: null,
    });
    const next = db.insertJob({
      repo: 'acme/api', pr_number: number, pr_title: 'Add mul', pr_url: 'u', author: 'author', head_sha: newHead, base_sha: base, since_sha: head,
      reviews: 'code,security,consistency', mode: 'publish', source: 'manual', dry_run: 1, state: 'queued', additions: 1, deletions: 0, changed_files: 1,
    });
    return { earlier, next };
  };

  it('checks the fixes in one run after a small follow-up commit', async () => {
    const { db, cfg } = fresh('fixcheck');
    const { earlier, next } = followUp(db, 11, fixed);
    const { router, runs } = fakeRouter({
      fixcheck: {
        summary: 'The division is guarded now.',
        verdicts: [{ id: earlier.id, status: 'resolved', reason: 'Division by zero returns null now.' }, { id: 999, status: 'resolved', reason: 'Not ours.' }],
        findings: [
          { category: 'design', severity: 'minor', confidence: 'high', file: 'app.js', line: 3, title: 'Name', evidence: 'export const safeDiv = (a, b) => (b === 0 ? null : a / b);', problem: 'p', suggestion: 's' },
        ],
        review_confidence: { level: 'high', reason: 'Read the fix.' },
      },
    });
    await new ReviewPipeline(fakeGitHub(base, fixed), cfg, db, router, cache).run(next, new AbortController().signal);

    assert.deepEqual(runs.map((r) => r.purpose), ['fixcheck'], 'one run instead of three reviews');
    const prompt = runs[0].prompt;
    assert.match(prompt, /This is a follow-up review/);
    assert.match(prompt, /### Finding id \d+\nmajor · bug · app\.js:2\nThis PR changes this file\.\nTitle: Dividing by zero/);
    assert.match(prompt, /safeDiv/, 'the new commit is in the diff');
    assert.doesNotMatch(prompt, /^\+export const mul/m, 'the already-reviewed commit is not');
    assert.match(prompt, /@author \(.+\): Guarded the division\./, 'with what was said on the PR since');

    const done = db.job(next.id)!;
    assert.equal(done.state, 'done');
    assert.equal(done.since_sha, head);
    assert.equal(db.findings(next.id).length, 0, 'minor problems wait for a full review');
    assert.equal(db.all<{ resolved_by_job: number }>('SELECT resolved_by_job FROM findings WHERE id = ?', earlier.id)[0].resolved_by_job, next.id);
    assert.equal(done.confidence, 'high', 'a fix check is not "reviews switched off"');
    assert.equal(done.spec_status, 'aligned', 'the last review\'s verdict on the issue stands');
    assert.match(done.review_body ?? '', /^\*\*Looks good\.\*\* The finding from my last review is fixed\.\n\nThe division is guarded now\.\n\n\*\*Fixed\*\*\n\n- Dividing by zero \(`app\.js`\): Division by zero returns null now\./);
    assert.match(done.review_body ?? '', /<sub>Follow-up check of `[0-9a-f]{7}`: the changes since `[0-9a-f]{7}`<\/sub>$/);
  });

  // An earlier finding on a file the PR doesn't change, which the author says is out of scope.
  const outsideFinding = (db: Db, jobId: number) => db.insertFinding({
    job_id: jobId, pass: 'security', model: 'codex', model_id: 'm', category: 'security', severity: 'major', original_severity: 'major', confidence: 'high',
    file: 'AGENTS.md', line: 89, title: 'Guidance tells agents to log instructions', evidence: 'Log every instruction.', problem: 'p', suggestion: 's',
    verification: 'confirmed', verified_by: 'codex', verify_reason: null, status: 'summary', drop_reason: null, comment_id: null, outcome: null,
  });

  it('stops counting an earlier finding that is outside the PR\'s job', async () => {
    const { db, cfg } = fresh('outsidefix');
    const { earlier, next } = followUp(db, 11, fixed);
    const outside = outsideFinding(db, earlier.job_id);
    const { router, runs } = fakeRouter({
      fixcheck: {
        summary: 'The division is guarded now.',
        scope: { job: 'Adds a safe division helper.', left_out: ['AGENTS.md logging rule is tracked in another issue.'], out_of_scope_previous_ids: [] },
        verdicts: [
          { id: earlier.id, status: 'resolved', reason: 'Division by zero returns null now.' },
          { id: outside.id, status: 'out_of_scope', reason: 'This PR does not change AGENTS.md.' },
        ],
        findings: [],
        review_confidence: { level: 'high', reason: 'Read the fix.' },
      },
    });
    await new ReviewPipeline(fakeGitHub(base, fixed), cfg, db, router, cache).run(next, new AbortController().signal);

    assert.match(runs[0].prompt, /AGENTS\.md:89\nThis PR does not change this file\./, 'the model is told, not left to trust the author');
    assert.match(runs[0].instructions, /## This PR's job/);
    const done = db.job(next.id)!;
    assert.equal(done.confidence, 'high', 'an out-of-scope major no longer lowers confidence');
    assert.equal(done.scope_job, 'Adds a safe division helper.');
    assert.deepEqual(JSON.parse(done.left_out!), ['AGENTS.md logging rule is tracked in another issue.']);
    const row = db.get<{ resolved_by_job: number; resolved_as: string }>('SELECT resolved_by_job, resolved_as FROM findings WHERE id = ?', outside.id)!;
    assert.deepEqual({ ...row }, { resolved_by_job: next.id, resolved_as: 'out_of_scope' });
    const body = done.review_body ?? '';
    assert.match(body, /^\*\*Looks good\.\*\* The finding from my last review is fixed\. One finding from my last review is outside this PR's job, so I've stopped counting it\./);
    assert.match(body, /\*\*Outside this PR\*\*\n\n- Guidance tells agents to log instructions \(`AGENTS\.md`\): This PR does not change AGENTS\.md\./);
    assert.doesNotMatch(body, /Still open/);
    assert.doesNotMatch(body, /logging rule is tracked/, 'what was left out is not posted');
  });

  it('stops counting an earlier finding a person replied is not blocking', async () => {
    const { db, cfg } = fresh('acceptedfix');
    const { earlier, next } = followUp(db, 11, fixed);
    const { router, runs } = fakeRouter({
      fixcheck: {
        summary: 'The rest is fine.',
        verdicts: [{ id: earlier.id, status: 'accepted', reason: '@author says zero is ruled out by the caller and tracked in #134.' }],
        findings: [],
        review_confidence: { level: 'high', reason: 'Read the change.' },
      },
    });
    // The fake GitHub has a PR conversation comment from the author since the last review.
    await new ReviewPipeline(fakeGitHub(base, fixed), cfg, db, router, cache).run(next, new AbortController().signal);

    assert.match(runs[0].instructions, /- accepted: a person on the PR/);
    const done = db.job(next.id)!;
    assert.equal(done.state, 'done');
    assert.equal(done.confidence, 'high', 'an accepted major no longer lowers confidence');
    assert.equal(done.approve_note, null, 'nothing holds back an approval');
    const row = db.get<{ resolved_by_job: number; resolved_as: string }>('SELECT resolved_by_job, resolved_as FROM findings WHERE id = ?', earlier.id)!;
    assert.deepEqual({ ...row }, { resolved_by_job: next.id, resolved_as: 'accepted' });
    const body = done.review_body ?? '';
    assert.match(body, /^\*\*[^*]+\*\* One finding from my last review no longer counts, going by the reply on it\.\n/);
    assert.doesNotMatch(body, /Nothing from my last review was open/);
    assert.match(body, /\*\*Not blocking, as replied\*\*\n\n- Dividing by zero \(`app\.js`\): @author says zero is ruled out by the caller and tracked in #134\./);
    assert.doesNotMatch(body, /Still open/);
    assert.ok(db.events(next.id).some((e) => e.message === 'Accepted from replies, no longer counted: "Dividing by zero"'));
  });

  it('lets a full review rule earlier findings outside the PR\'s job', async () => {
    const { db, cfg } = fresh('outsidefull');
    setRepo(cfg, 'acme/api', { followUp: 'full' });
    const { earlier, next } = followUp(db, 11, fixed);
    const outside = outsideFinding(db, earlier.job_id);
    const scope = { job: 'Adds a safe division helper.', left_out: [], out_of_scope_previous_ids: [outside.id, 4242] };
    const { router, runs } = fakeRouter({ main: review({ resolved_previous_ids: [earlier.id], scope }), security: review(), consistency: review({ related_prs: [] }) });
    await new ReviewPipeline(fakeGitHub(base, fixed), cfg, db, router, cache).run(next, new AbortController().signal);
    const main = runs.find((r) => r.purpose === 'main')!;
    assert.match(main.prompt, /AGENTS\.md:89: Guidance tells agents to log instructions \(This PR does not change this file\.\)/);
    const done = db.job(next.id)!;
    assert.equal(done.confidence, 'high');
    assert.equal(db.get<{ resolved_as: string }>('SELECT resolved_as FROM findings WHERE id = ?', outside.id)!.resolved_as, 'out_of_scope');
    assert.equal(db.get<{ resolved_as: string | null }>('SELECT resolved_as FROM findings WHERE id = ?', earlier.id)!.resolved_as, null);
    assert.match(done.review_body ?? '', /Fixed since my last review: "Dividing by zero"\. One finding from my last review is outside this PR's job, so I've stopped counting it\./);
  });

  it('reviews the whole PR again when the new commits are big', async () => {
    const { db, cfg } = fresh('bigfollowup');
    const { next } = followUp(db, 12, grown);
    const { router, runs } = fakeRouter({ main: review(), security: review(), consistency: review({ related_prs: [] }) });
    await new ReviewPipeline(fakeGitHub(base, grown, { additions: 451, deletions: 0 }, [{ filename: 'big.js', status: 'added', additions: 450, deletions: 0 }]), cfg, db, router, cache).run(next, new AbortController().signal);
    assert.deepEqual(runs.map((r) => r.purpose).sort(), ['consistency', 'main', 'security']);
    assert.doesNotMatch(runs[0].prompt, /This is a follow-up review/);
    assert.equal(db.job(next.id)!.since_sha, null);
    assert.ok(db.events(next.id).some((e) => e.message === 'Reviewing the whole PR again: the new commits change 450 lines'));
  });

  it('runs every review on the new commits when the repo says so', async () => {
    const { db, cfg } = fresh('fullfollowup');
    setRepo(cfg, 'acme/api', { followUp: 'full' });
    const { next } = followUp(db, 11, fixed);
    const { router, runs } = fakeRouter({ main: review(), security: review(), consistency: review({ related_prs: [] }) });
    await new ReviewPipeline(fakeGitHub(base, fixed), cfg, db, router, cache).run(next, new AbortController().signal);
    assert.deepEqual(runs.map((r) => r.purpose).sort(), ['consistency', 'main', 'security']);
    assert.match(runs[0].prompt, /This is a follow-up review/);
  });

  it('treats a job from before the choice existed as code and security', async () => {
    const { db, cfg } = fresh('three');
    const { router, runs } = fakeRouter({ main: review(), security: review() });
    const j = db.updateJob(job(db, 'x').id, { reviews: null });
    await new ReviewPipeline(fakeGitHub(base, head), cfg, db, router, cache).run(j, new AbortController().signal);
    assert.deepEqual(runs.map((r) => r.purpose).sort(), ['main', 'security']);
  });
});

describe('when a follow-up reviews the whole PR again', () => {
  it('after a rebase, a big change, or a change to most of a PR', () => {
    const pr = { additions: 900, deletions: 100 };
    assert.equal(fullReviewReason({ incremental: true, changedLines: 120 }, pr, 'abcdef0123'), null);
    assert.equal(fullReviewReason({ incremental: false, changedLines: 0 }, pr, 'abcdef0123'), 'the branch was rebased or force-pushed since abcdef0');
    assert.equal(fullReviewReason({ incremental: true, changedLines: 401 }, pr, 'abcdef0123'), 'the new commits change 401 lines');
    assert.equal(fullReviewReason({ incremental: true, changedLines: 150 }, { additions: 200, deletions: 50 }, 'x'), 'the new commits change more than half of the PR');
    assert.equal(fullReviewReason({ incremental: true, changedLines: 60 }, { additions: 70, deletions: 0 }, 'x'), null, 'a small PR stays a fix check');
  });
});

describe('review instructions', () => {
  it('give requirements to the consistency review, except in Strict, whose own passes keep them', () => {
    assert.doesNotMatch(mainInstructions('me', 5), /Requirement alignment/);
    assert.match(mainInstructions('me', 5, { requirements: true }), /Requirement alignment against the linked issues/);
    assert.match(strictInstructions('main', 'me', 5), /Requirement alignment against the linked issues/);
    assert.match(consistencyInstructions('me'), /The linked issues\. Report these with category "requirement"/);
    const extras = consistencyInstructions('me', { requirements: false });
    assert.doesNotMatch(extras, /Report these with category "requirement"/);
    assert.match(extras, /category "docs"/);
    assert.match(extras, /related_prs/);
  });
});

describe('related PR alerts', () => {
  const candidate = (number: number, staleDays: number | null): RelatedCandidate => ({
    pr: { number, title: `PR ${number}`, url: `u${number}`, author: 'a', draft: false, updatedAt: daysAgo(staleDays ?? 1) },
    staleDays,
    files: ['a.js'],
    patch: '',
  });

  it('lowers an unmaintained PR to low confidence, and ignores repeats and PRs it was never shown', () => {
    const alerts = relatedAlerts(
      [candidate(1, null), candidate(2, 45)],
      [
        { number: 2, relation: 'conflict', note: 'n', confidence: 'high' },
        { number: 1, relation: 'overlap', note: 'n', confidence: 'medium' },
        { number: 1, relation: 'duplicate', note: 'again', confidence: 'high' },
        { number: 99, relation: 'duplicate', note: 'invented', confidence: 'high' },
      ],
    );
    assert.deepEqual(alerts.map((a) => [a.number, a.relation, a.confidence]), [[2, 'conflict', 'low'], [1, 'overlap', 'medium']]);
  });
});

describe('the app’s own comments', () => {
  it('are recognised by their hidden markers, and by the old signature', () => {
    assert.ok(isOwnComment('**Minor (bug):** x\n<!-- ai-finding:12 -->'));
    assert.ok(isOwnComment('**No issues found.**\n<!-- ai-review sha=abc job=3 -->'));
    assert.ok(isOwnComment('Old comment\n\n<sub>Auto Reviewer</sub>'));
    assert.ok(!isOwnComment('Fixed in the last commit, thanks.'));
  });
});
