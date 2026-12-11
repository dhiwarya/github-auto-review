import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { ContextStore } from '../src/context/store.ts';
import { Db } from '../src/db.ts';
import type { RepoCache } from '../src/git/mirror.ts';
import type { GitHub } from '../src/github/client.ts';
import type { Router, RouterTask } from '../src/llm/router.ts';
import { ReviewPipeline } from '../src/review/pipeline.ts';
import { readPolicy } from '../src/review/policy.ts';
import { SettingsStore } from '../src/settings.ts';
import type { Job } from '../src/types.ts';
import { setRepo } from './helpers.ts';

const repo = 'owner/repo';
const docsRepo = 'owner/handbook';
const base = 'b'.repeat(40);
const head = 'a'.repeat(40);
const fixed = 'c'.repeat(40);
const file = {
  filename: 'app.js', status: 'modified', additions: 1, deletions: 1,
  patch: '@@ -1 +1 @@\n-export const limit = 10;\n+export const limit = 0;',
} as const;

const review = (over: Record<string, unknown> = {}) => ({
  summary: 'Changes the limit.',
  spec_alignment: { status: 'not_checked', notes: '' },
  findings: [],
  questions_for_author: [],
  resolved_previous_ids: [],
  review_confidence: { level: 'high', reason: 'Read it all.' },
  ...over,
});

describe('Deadline pipeline', () => {
  let dir: string;
  let db: Db;
  let cfg: SettingsStore;
  let cache: RepoCache;
  let fetchedDocs: string[];

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'review-deadline-'));
    db = new Db(dir);
    cfg = new SettingsStore(db);
    setRepo(cfg, repo, { dryRun: false, mode: 'publish', docs: { docsRepo, paths: ['docs/'] } });
    fs.writeFileSync(path.join(dir, file.filename), 'export const limit = 0;\n');
    fs.mkdirSync(path.join(dir, 'notes'));
    fs.writeFileSync(path.join(dir, 'notes/decisions.md'), 'Use the agreed limit.\n');
    fetchedDocs = [];
    cache = {
      exists: async () => true,
      fetchPr: async () => {},
      fetchPrHeads: async () => new Map(),
      worktree: async () => ({ dir, cleanup: async () => {} }),
      mergeBase: async () => base,
      mergedSources: async () => [],
      history: async () => [],
      readFile: async () => null,
      hasCommit: async () => true,
      isAncestor: async () => true,
      diffFiles: async () => [file],
      fetchDefault: async (name: string) => {
        fetchedDocs.push(name);
        return base;
      },
      worktreeAt: async (_name: string, _sha: string, destination: string) => {
        fs.mkdirSync(destination, { recursive: true });
        fs.writeFileSync(path.join(destination, 'guide.md'), 'The guide.\n');
        return { cleanup: async () => {} };
      },
    } as unknown as RepoCache;
  });

  afterEach(() => {
    db.sql.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  function job(over: Partial<Job> = {}) {
    return db.insertJob({
      repo, pr_number: 1, pr_title: 'Change the limit', pr_url: '', author: 'author',
      head_sha: head, base_sha: base, since_sha: null, reviews: 'security,consistency', mode: 'publish',
      source: 'manual', dry_run: 0, state: 'queued', additions: 1, deletions: 1, changed_files: 1, ...over,
    });
  }

  function earlierFinding(severity: 'major' | 'blocker') {
    const first = job({ state: 'done', spec_status: 'aligned' });
    const finding = db.insertFinding({
      ...deadlineFinding(severity), job_id: first.id, pass: 'main', model: 'codex', model_id: null,
      original_severity: severity, confidence: 'high', status: 'inline', verification: 'confirmed',
      verified_by: 'codex', verify_reason: null, drop_reason: null, comment_id: null, outcome: null,
    });
    return { first, finding };
  }

  function fixture(answers: Record<string, unknown>, sha = head) {
    const sent: { event: string; body: string }[] = [];
    const runs: { purpose: string; prompt: string; instructions: string }[] = [];
    let linkedLookups = 0;
    const gh = {
      me: 'reviewer',
      token: '',
      rateLimits: new Map(),
      octokit: {
        graphql: async () => {
          linkedLookups++;
          return { repository: { pullRequest: { closingIssuesReferences: { nodes: [] } } } };
        },
        paginate: async (fn: (params: unknown) => Promise<{ data: unknown[] }>, params: unknown) => (await fn(params)).data,
        rest: {
          pulls: {
            get: async () => ({ data: {
              title: 'Change the limit', body: 'Addresses #42.', html_url: '', user: { login: 'author' },
              draft: false, state: 'open', head: { sha, ref: 'feature' }, base: { sha: base, ref: 'main', repo: { full_name: repo } },
              additions: 1, deletions: 1, changed_files: 1, labels: [], requested_reviewers: [],
            } }),
            list: async () => ({ data: [] }),
            listFiles: async () => ({ data: [file] }),
            listReviews: async () => ({ data: [] }),
            listReviewComments: async () => ({ data: [] }),
            listCommentsForReview: async () => ({ data: [] }),
            createReview: async (posted: { event: string; body: string }) => {
              sent.push(posted);
              const state = posted.event === 'APPROVE' ? 'APPROVED' : posted.event === 'REQUEST_CHANGES' ? 'CHANGES_REQUESTED' : 'COMMENTED';
              return { data: { id: sent.length, html_url: '', state } };
            },
          },
          issues: {
            getLabel: async () => ({}),
            addLabels: async () => ({}),
            listComments: async () => ({ data: [] }),
          },
        },
      },
    } as unknown as GitHub;
    const router = {
      run: async (_jobId: number, purpose: string, task: RouterTask) => {
        runs.push({ purpose, prompt: task.prompt, instructions: task.instructions });
        assert.ok(purpose in answers, 'unexpected model pass: ' + purpose);
        return { provider: 'codex', model: null, output: answers[purpose] };
      },
    } as unknown as Router;
    return { sent, runs, linkedLookups: () => linkedLookups, pipeline: new ReviewPipeline(gh, cfg, db, router, cache, new ContextStore(db)) };
  }

  const deadlineFinding = (severity: 'blocker' | 'major') => ({
    category: 'bug' as const, severity, confidence: 'high' as const, file: file.filename, line: 1,
    title: 'Wrong result', evidence: 'export const limit = 0;', problem: 'The result is wrong.', suggestion: 'Correct the calculation.',
  });

  for (const severity of ['major', 'blocker'] as const) {
    it(`runs one Deadline pass and ${severity === 'major' ? 'approves with a medium-confidence major' : 'holds approval for a blocker'}`, async () => {
      setRepo(cfg, repo, { profile: 'deadline', context: {
        decisions: [{ repo: null, path: 'notes/decisions.md' }], sources: [{ repo: docsRepo }],
      } });
      const { pipeline, sent, runs, linkedLookups } = fixture({ main: review({
        findings: [deadlineFinding(severity)], questions_for_author: ['An unrelated question?'],
        spec_alignment: { status: 'misaligned', notes: 'Unexpected requirement check.' },
        review_confidence: { level: 'medium', reason: 'Could not fully trace one path.' },
      }) });
      if (severity === 'blocker') assert.ok(cfg.update({ ...cfg.all, models: { ...cfg.models, doubleCheck: false } }).ok);
      const j = job();
      await pipeline.run(j, new AbortController().signal);

      assert.deepEqual(runs.map((r) => r.purpose), ['main']);
      assert.match(runs[0].instructions, /Report blockers only/);
      assert.match(runs[0].prompt, /notes\/decisions\.md/);
      assert.doesNotMatch(runs[0].prompt, /Where the docs are|Other open pull requests/);
      assert.deepEqual(fetchedDocs, []);
      assert.equal(linkedLookups(), 0);
      assert.equal(db.evidence(j.id)?.context, undefined);
      const done = db.job(j.id)!;
      assert.equal(readPolicy(done)?.settings.profile, 'deadline');
      assert.equal(done.confidence, 'medium');
      assert.equal(done.confidence_notes, 'Could not fully trace one path.');
      assert.equal(done.spec_status, 'not_checked');
      assert.equal(sent[0].event, severity === 'major' ? 'APPROVE' : 'COMMENT');
      assert.match(sent[0].body, /<sub>Deadline review of `[0-9a-f]{7}` · Deadline profile: only blockers in the changed code were checked<\/sub>$/);
      assert.doesNotMatch(sent[0].body, /An unrelated question|Unexpected requirement check/);
      assert.equal(db.findings(j.id)[0].drop_reason, severity === 'major' ? 'deadline profile: only blockers' : null);
    });
  }

  it('double-checks Deadline blockers and drops refuted and downgraded findings', async () => {
    setRepo(cfg, repo, { profile: 'deadline' });
    const { pipeline, sent, runs } = fixture({
      main: review({ findings: [deadlineFinding('blocker'), { ...deadlineFinding('blocker'), category: 'security', title: 'Access check bypass' }] }),
      verify: { verdicts: [
        { id: 0, verdict: 'confirmed', adjusted_severity: 'major', reason: 'The impact is limited.' },
        { id: 1, verdict: 'refuted', adjusted_severity: 'blocker', reason: 'The caller checks access.' },
      ] },
    });
    const j = job({ reviews: 'consistency' });
    await pipeline.run(j, new AbortController().signal);

    assert.deepEqual(runs.map((r) => r.purpose), ['main', 'verify']);
    assert.equal(sent[0].event, 'APPROVE');
    assert.deepEqual(db.findings(j.id).map((f) => [f.status, f.drop_reason]), [
      ['dropped', 'deadline profile: only blockers'], ['dropped', 'refuted by codex: The caller checks access.'],
    ]);
  });

  for (const severity of ['major', 'blocker'] as const) {
    it(`applies Deadline approval rules to an earlier Standard ${severity} on a full review and re-check`, async () => {
      const { finding: earlier } = earlierFinding(severity);
      setRepo(cfg, repo, { profile: 'deadline' });
      const { pipeline, sent, runs } = fixture({ main: review(), recheck: {
        summary: 'The earlier finding is still open.', verdicts: [{ id: earlier.id, status: 'open', reason: 'The code is unchanged.' }],
        review_confidence: { level: 'medium', reason: 'A path could not be traced.' },
      } });
      const full = job({ kind: 'audit' });
      await pipeline.run(full, new AbortController().signal);
      const recheck = db.updateJob(job({ kind: 'recheck' }).id, { review_policy: db.job(full.id)!.review_policy });
      setRepo(cfg, repo, { profile: 'standard' });
      await pipeline.run(recheck, new AbortController().signal);

      assert.deepEqual(runs.map((r) => r.purpose), ['main', 'recheck']);
      assert.deepEqual(sent.map((r) => r.event), severity === 'major' ? ['APPROVE', 'APPROVE'] : ['COMMENT', 'REQUEST_CHANGES']);
      assert.equal(db.job(full.id)!.confidence, 'high');
      assert.equal(db.job(recheck.id)!.confidence_notes, 'A path could not be traced.');
      assert.equal(readPolicy(db.job(recheck.id)!)?.settings.profile, 'deadline');
    });
  }

  it('drops new majors during a Deadline fix check', async () => {
    earlierFinding('major');
    const next = job({ head_sha: fixed, since_sha: head });
    setRepo(cfg, repo, { profile: 'deadline' });
    const { pipeline, sent, runs } = fixture({ fixcheck: {
      summary: 'The change updates the limit.', verdicts: [], findings: [deadlineFinding('major')],
      review_confidence: { level: 'high', reason: 'Read the new commits.' },
    } }, fixed);
    await pipeline.run(next, new AbortController().signal);

    assert.deepEqual(runs.map((r) => r.purpose), ['fixcheck']);
    assert.equal(db.findings(next.id)[0].drop_reason, 'deadline profile: only blockers');
    assert.equal(sent[0].event, 'APPROVE');
    assert.match(sent[0].body, /^\*\*Approved\.\*\*/);
  });

  it('uses the combined Deadline pass for a full follow-up', async () => {
    earlierFinding('major');
    setRepo(cfg, repo, { profile: 'deadline', followUp: 'full' });
    const { pipeline, sent, runs } = fixture({ main: review({ findings: [deadlineFinding('major')] }) }, fixed);
    const next = job({ head_sha: fixed, since_sha: head });
    await pipeline.run(next, new AbortController().signal);

    assert.deepEqual(runs.map((r) => r.purpose), ['main']);
    assert.match(runs[0].prompt, /This is a follow-up review/);
    assert.equal(db.findings(next.id)[0].drop_reason, 'deadline profile: only blockers');
    assert.equal(sent[0].event, 'APPROVE');
  });

  it('keeps the docs review when a docs-only repo selects Deadline', async () => {
    setRepo(cfg, repo, { profile: 'deadline', docsOnly: true });
    const { pipeline, runs, linkedLookups } = fixture({ consistency: review({ spec_alignment: { status: 'no_spec', notes: '' }, related_prs: [] }) });
    const j = job({ reviews: 'consistency' });
    await pipeline.run(j, new AbortController().signal);

    assert.deepEqual(runs.map((r) => r.purpose), ['consistency']);
    assert.deepEqual(fetchedDocs, [docsRepo]);
    assert.equal(linkedLookups(), 1);
    assert.equal(readPolicy(db.job(j.id)!)?.settings.profile, 'deadline');
    assert.match(db.job(j.id)!.review_body!, /Consistency review of/);
  });
});
