import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { Db } from '../src/db.ts';
import type { GitHub } from '../src/github/client.ts';
import type { OpenPr } from '../src/github/watch.ts';
import { approvalSummary, MergeAll, mergeAllPlan, type MergeAllRecord } from '../src/jobs/merge-all.ts';
import { SettingsStore } from '../src/settings.ts';
import { setRepo } from './helpers.ts';

const HEAD = 'a'.repeat(40);
const NEW = 'd'.repeat(40);
const minutesAgo = (m: number) => new Date(Date.now() - m * 60_000).toISOString();
const review = (login: string, state: string, minutes = 30) => ({ user: { login }, state, submitted_at: minutesAgo(minutes) });

describe('who approved, by the majority rule', () => {
  it('approves when more than half of the reviewers approved', () => {
    const s = approvalSummary([review('alice', 'APPROVED'), review('bob', 'APPROVED')], ['carol'], [], 'author');
    assert.deepEqual(s.approvals, ['alice', 'bob']);
    assert.deepEqual(s.pending, ['carol']);
    assert.equal(s.approved, true);
  });

  it('half is not a majority, and a requested team counts as one reviewer', () => {
    assert.equal(approvalSummary([review('alice', 'APPROVED')], ['bob'], [], 'author').approved, false);
    const s = approvalSummary([review('alice', 'APPROVED'), review('bob', 'APPROVED')], ['carol'], ['docs'], 'author');
    assert.deepEqual(s.pending, ['carol', 'team:docs']);
    assert.equal(s.approved, false, '2 of 4');
  });

  it('one approval with nobody else requested is a majority', () => {
    assert.equal(approvalSummary([review('alice', 'APPROVED')], [], [], 'author').approved, true);
    assert.equal(approvalSummary([], [], [], 'author').approved, false, 'nobody approved');
  });

  it('any standing change request blocks, even against a majority', () => {
    const s = approvalSummary([review('alice', 'APPROVED'), review('bob', 'APPROVED'), review('carol', 'CHANGES_REQUESTED')], [], [], 'author');
    assert.deepEqual(s.objections, ['carol']);
    assert.equal(s.approved, false);
  });

  it('keeps each person\'s latest review; comments change nothing; dismissals clear it', () => {
    const s = approvalSummary([
      review('alice', 'CHANGES_REQUESTED', 60),
      review('alice', 'APPROVED', 20),
      review('alice', 'COMMENTED', 10),
      review('bob', 'APPROVED', 50),
      review('bob', 'DISMISSED', 40),
    ], [], [], 'author');
    assert.deepEqual(s.approvals, ['alice']);
    assert.deepEqual(s.objections, []);
    assert.equal(s.approved, true);
  });

  it('ignores the author, and someone asked to review again is pending', () => {
    const s = approvalSummary([review('Author', 'APPROVED'), review('alice', 'APPROVED'), review('bob', 'APPROVED')], ['bob', 'author'], [], 'author');
    assert.deepEqual(s.approvals, ['alice']);
    assert.deepEqual(s.pending, ['bob']);
    assert.equal(s.approved, false, '1 of 2');
  });

  it('remembers when the latest counted approval came', () => {
    const s = approvalSummary([review('alice', 'APPROVED', 30), review('bob', 'APPROVED', 3)], [], [], 'author');
    const age = Date.now() - Date.parse(s.approvedAt!);
    assert.ok(age > 2 * 60_000 && age < 4 * 60_000, 'bob approved 3 minutes ago');
  });
});

const record = (over: Partial<MergeAllRecord> = {}): MergeAllRecord => ({
  repo: 'acme/docs', number: 1, title: 'Docs', url: 'u', author: 'author', state: 'open', draft: 0, head_sha: HEAD, head_ref: 'feature/x', base_ref: 'feature',
  mergeable_state: 'clean', approvals: '["alice"]', objections: '[]', pending: '[]', approved_at: minutesAgo(30), gh_updated_at: 't1',
  checked_at: new Date().toISOString(), hold: 0, note: null, failed_sha: null, failed_at: null, updated_from_sha: null, merged_at: null,
  merged_by: null, merged_by_app: 0, ...over,
});
const on: Parameters<typeof mergeAllPlan>[1] = {
  dryRun: false, mergeAll: { enabled: true, method: 'squash', excludeBranches: ['main', 'dev'], noUpdateBranches: [], delayMin: 5, ignoreFailingChecks: false },
};
const plan = (over: Partial<MergeAllRecord> = {}, s = on) => mergeAllPlan(record(over), s);

describe('what the merger does with a PR', () => {
  it('merges an approved, mergeable PR once the wait is over', () => {
    assert.deepEqual(plan(), { status: 'waiting', note: 'Merging', at: null, go: true, action: 'merge' });
    const waiting = plan({ approved_at: minutesAgo(2) });
    assert.equal(waiting.go, false);
    assert.equal(waiting.note, 'Merges after the wait');
    assert.ok(waiting.at);
  });

  it('updates a branch that is behind, once per head', () => {
    assert.equal(plan({ mergeable_state: 'behind' }).action, 'update');
    const after = plan({ mergeable_state: 'behind', updated_from_sha: HEAD });
    assert.equal(after.go, false);
    assert.equal(after.note, 'Branch updated, waiting for GitHub');
  });

  it('waits when a behind PR targets or comes from a branch on the no-update list', () => {
    const settings = { ...on, mergeAll: { ...on.mergeAll, excludeBranches: ['main'], noUpdateBranches: ['dev', 'unit/*'] } };
    for (const [base, head, matched] of [
      ['dev', 'feature/x', 'dev'],
      ['feature/x', 'dev', 'dev'],
      ['feature/x', 'unit/x', 'unit/x'],
    ]) {
      assert.deepEqual(plan({ mergeable_state: 'behind', base_ref: base, head_ref: head }, settings), {
        status: 'waiting', note: `Behind ${base}; not updated automatically for PRs into or from ${matched}`, at: null, go: false, action: null,
      });
    }
    assert.equal(plan({ mergeable_state: 'behind' }, settings).action, 'update');
    assert.equal(plan({ mergeable_state: 'behind', head_ref: null }, settings).action, 'update');
  });

  it('stays off when switched off, in a dry run, or for an excluded base branch', () => {
    assert.equal(plan({}, { ...on, mergeAll: { ...on.mergeAll, enabled: false } }).status, 'off');
    assert.equal(plan({}, { ...on, dryRun: true }).note, 'Not during a dry run');
    assert.equal(plan({ base_ref: 'main' }).note, 'Off for PRs into main');
    assert.equal(plan({ base_ref: 'main' }, { ...on, mergeAll: { ...on.mergeAll, excludeBranches: [] } }).go, true);
  });

  it('waits for people: holds, drafts, objections and too few approvals', () => {
    assert.equal(plan({ hold: 1 }).status, 'held');
    assert.equal(plan({ draft: 1 }).go, false);
    assert.deepEqual([plan({ objections: '["bob"]' }).status, plan({ objections: '["bob"]' }).note], ['blocked', '@bob requested changes']);
    assert.deepEqual([plan({ pending: '["bob"]' }).status, plan({ pending: '["bob"]' }).note], ['none', '1 of 2 approved']);
    assert.equal(plan({ approvals: '[]' }).note, 'No approvals yet');
  });

  it('waits for GitHub: conflicts, checks, and an unknown state', () => {
    assert.equal(plan({ mergeable_state: 'dirty' }).status, 'blocked');
    assert.equal(plan({ mergeable_state: 'blocked' }).note, 'Waiting for required checks or reviews');
    assert.deepEqual(plan({ mergeable_state: 'unstable' }), { status: 'waiting', note: 'Some checks are failing or still running', at: null, go: false, action: null });
    assert.equal(plan({ mergeable_state: null }).go, false);
  });

  it('can merge with failing optional checks once the wait is over', () => {
    const settings = { ...on, mergeAll: { ...on.mergeAll, ignoreFailingChecks: true } };
    const unstable = { mergeable_state: 'unstable' };
    const waiting = plan({ ...unstable, approved_at: minutesAgo(2) }, settings);
    assert.equal(waiting.go, false);
    assert.equal(waiting.note, 'Merges after the wait');
    assert.ok(waiting.at);
    assert.deepEqual(plan(unstable, settings), { status: 'waiting', note: 'Merging', at: null, go: true, action: 'merge' });
    assert.deepEqual(plan({ mergeable_state: 'blocked' }, settings), { status: 'waiting', note: 'Waiting for required checks or reviews', at: null, go: false, action: null });
    assert.equal(plan({ ...unstable, failed_sha: HEAD, failed_at: minutesAgo(5) }, settings).status, 'failed');
  });

  it('retries a failure after 30 minutes, or at once on a new commit', () => {
    const failed = plan({ failed_sha: HEAD, failed_at: minutesAgo(5), note: 'Merge failed: nope' });
    assert.deepEqual([failed.status, failed.note, failed.go], ['failed', 'Merge failed: nope', false]);
    assert.equal(plan({ failed_sha: HEAD, failed_at: minutesAgo(31) }).go, true);
    assert.equal(plan({ failed_sha: NEW, failed_at: minutesAgo(1) }).go, true);
  });

  it('shows merges as merged', () => {
    assert.equal(plan({ state: 'merged', merged_by_app: 1, note: 'Merged by auto-merge (squash)' }).note, 'Merged by auto-merge (squash)');
    assert.equal(plan({ state: 'merged', merged_by: 'bob' }).note, 'Merged by @bob');
  });
});

// GitHub for some PRs. Every call is recorded, so a test can prove nothing else was written.
function fakeGitHub(prs: Record<number, Record<string, unknown>>, reviews: Record<number, unknown[]>, { behindBy = 0, mergeFails = false } = {}) {
  const calls: { method: string; args: Record<string, unknown> }[] = [];
  const data = (n: number) => ({
    title: `PR ${n}`, html_url: `https://github.com/acme/docs/pull/${n}`, user: { login: 'author' }, draft: false, state: 'open', merged: false,
    head: { sha: HEAD, ref: `b${n}` }, base: { ref: 'feature', repo: { full_name: 'acme/docs' } }, requested_reviewers: [], requested_teams: [],
    mergeable_state: 'clean', updated_at: 't1', merged_at: null, merged_by: null, ...prs[n],
  });
  const handlers: Record<string, (args: Record<string, unknown>) => unknown> = {
    'pulls.get': (a) => ({ data: data(a.pull_number as number) }),
    'pulls.listReviews': (a) => ({ data: reviews[a.pull_number as number] ?? [] }),
    'repos.compareCommitsWithBasehead': () => ({ data: { behind_by: behindBy } }),
    'pulls.updateBranch': (a) => {
      prs[a.pull_number as number] = { ...prs[a.pull_number as number], head: { sha: NEW, ref: 'b' }, mergeable_state: 'unstable', updated_at: 't2' };
      return { data: {} };
    },
    'pulls.merge': (a) => {
      if (mergeFails) throw Object.assign(new Error('Base branch was modified.'), { status: 405, response: { data: { message: 'Base branch was modified.' } } });
      prs[a.pull_number as number] = { ...prs[a.pull_number as number], state: 'closed', merged: true, merged_by: { login: 'me' } };
      return { data: { merged: true } };
    },
  };
  // Any endpoint: known ones answer, anything else is recorded and fails the run.
  const rest = new Proxy({}, {
    get: (_t, group: string) => new Proxy({}, {
      get: (_u, name: string) => async (args: Record<string, unknown>) => {
        const method = `${group}.${name}`;
        calls.push({ method, args });
        const handler = handlers[method];
        if (!handler) throw new Error(`unexpected GitHub call ${method}`);
        return handler(args);
      },
    }),
  });
  const gh = {
    me: 'me',
    octokit: {
      rest,
      paginate: async (fn: (p: unknown) => Promise<{ data: unknown[] }>, params: unknown) => (await fn(params)).data,
      graphql: async () => {
        calls.push({ method: 'graphql', args: {} });
        throw new Error('unexpected GraphQL call');
      },
    },
  } as unknown as GitHub;
  const writes = () => calls.filter((c) => !['pulls.get', 'pulls.listReviews', 'repos.compareCommitsWithBasehead'].includes(c.method));
  return { gh, calls, writes };
}

describe('merging approved PRs in a repo', () => {
  let dir: string;
  let db: Db;
  let cfg: SettingsStore;
  const pr = (number: number, over: Partial<OpenPr> = {}): OpenPr => ({
    repo: 'acme/docs', number, title: `PR ${number}`, url: 'u', author: 'author', draft: false, headSha: HEAD, baseRef: 'feature', requestedReviewers: [], updatedAt: 't1', ...over,
  });
  const open = (...prs: OpenPr[]) => new Map([['acme/docs', prs]]);

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'prr-merge-all-'));
    db = new Db(dir);
    cfg = new SettingsStore(db);
    setRepo(cfg, 'acme/docs', { dryRun: false, mergeAll: { enabled: true, method: 'rebase', excludeBranches: ['main'], delayMin: 5 } });
  });

  afterEach(() => {
    db.sql.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('merges the checked commit with the repo\'s method, and writes nothing else to GitHub', async () => {
    const { gh, writes } = fakeGitHub({ 1: {} }, { 1: [review('alice', 'APPROVED'), review('bob', 'COMMENTED')] });
    const merger = new MergeAll(gh, cfg, db);
    await merger.refresh(open(pr(1)));
    assert.deepEqual(writes(), [{ method: 'pulls.merge', args: { owner: 'acme', repo: 'docs', pull_number: 1, sha: HEAD, merge_method: 'rebase' } }]);
    const row = merger.record('acme/docs', 1)!;
    assert.equal(row.state, 'merged');
    assert.equal(row.merged_by_app, 1);
    assert.equal(merger.page().prs[0].merge.note, 'Merged by auto-merge (rebase)');
  });

  it('rechecks and merges an unstable PR when the repo allows it', async () => {
    const { gh, calls, writes } = fakeGitHub({ 1: { mergeable_state: 'unstable' } }, { 1: [review('alice', 'APPROVED')] });
    const merger = new MergeAll(gh, cfg, db);
    const { mergeAll } = cfg.forRepo('acme/docs');
    assert.equal(mergeAll.ignoreFailingChecks, false);
    await merger.refresh(open(pr(1)));
    assert.deepEqual(writes(), []);

    setRepo(cfg, 'acme/docs', { mergeAll: { ...mergeAll, ignoreFailingChecks: true } });
    await merger.refresh(open(pr(1)));
    assert.equal(calls.filter((c) => c.method === 'pulls.get').length, 2, 'the PR was read fresh before merging');
    assert.deepEqual(writes().map((c) => c.method), ['pulls.merge']);
    assert.equal(merger.page().prs[0].merge.note, 'Merged by auto-merge (rebase, checks failing)');
  });

  it('waits five minutes after the latest approval', async () => {
    const { gh, writes } = fakeGitHub({ 1: {} }, { 1: [review('alice', 'APPROVED', 2)] });
    const merger = new MergeAll(gh, cfg, db);
    await merger.refresh(open(pr(1)));
    assert.deepEqual(writes(), []);
    assert.equal(merger.page().prs[0].merge.note, 'Merges after the wait');
  });

  it('updates a branch GitHub calls behind, and merges only on a later check', async () => {
    const prs = { 1: { mergeable_state: 'behind' } as Record<string, unknown> };
    const { gh, writes } = fakeGitHub(prs, { 1: [review('alice', 'APPROVED')] });
    const merger = new MergeAll(gh, cfg, db);
    await merger.refresh(open(pr(1)));
    assert.deepEqual(writes().map((c) => c.method), ['pulls.updateBranch']);
    assert.deepEqual(writes()[0].args, { owner: 'acme', repo: 'docs', pull_number: 1, expected_head_sha: HEAD });
    assert.equal(merger.record('acme/docs', 1)!.updated_from_sha, HEAD);

    // The update is a new commit; checks run, then GitHub allows the merge.
    await merger.refresh(open(pr(1, { headSha: NEW, updatedAt: 't2' })));
    assert.equal(writes().length, 1, 'checks are still running');
    prs[1] = { ...prs[1], mergeable_state: 'clean' };
    await merger.refresh(open(pr(1, { headSha: NEW, updatedAt: 't3' })));
    assert.deepEqual(writes().map((c) => c.method), ['pulls.updateBranch', 'pulls.merge']);
    assert.equal(writes()[1].args.sha, NEW);
  });

  it('updates instead of merging when the base moved on, even if GitHub doesn\'t require it', async () => {
    const { gh, writes } = fakeGitHub({ 1: {} }, { 1: [review('alice', 'APPROVED')] }, { behindBy: 3 });
    assert.deepEqual(cfg.forRepo('acme/docs').mergeAll.noUpdateBranches, []);
    await new MergeAll(gh, cfg, db).refresh(open(pr(1)));
    assert.deepEqual(writes().map((c) => c.method), ['pulls.updateBranch']);
  });

  it('merges directly when GitHub allows it and the base is on the no-update list', async () => {
    const { mergeAll } = cfg.forRepo('acme/docs');
    setRepo(cfg, 'acme/docs', { mergeAll: { ...mergeAll, noUpdateBranches: ['dev'] } });
    const { gh, calls, writes } = fakeGitHub({ 1: { base: { ref: 'dev', repo: { full_name: 'acme/docs' } } } }, { 1: [review('alice', 'APPROVED')] }, { behindBy: 3 });
    await new MergeAll(gh, cfg, db).refresh(open(pr(1, { baseRef: 'dev' })));
    assert.deepEqual(writes().map((c) => c.method), ['pulls.merge']);
    assert.equal(calls.some((c) => c.method === 'repos.compareCommitsWithBasehead'), false);
  });

  it('reads and stores the head branch of a pre-migration PR before updating', async () => {
    const { gh, calls, writes } = fakeGitHub({ 1: { mergeable_state: 'behind', head: { sha: HEAD, ref: 'dev' } } }, { 1: [review('alice', 'APPROVED')] });
    const { mergeAll } = cfg.forRepo('acme/docs');
    setRepo(cfg, 'acme/docs', { mergeAll: { ...mergeAll, delayMin: 60 } });
    await new MergeAll(gh, cfg, db).refresh(open(pr(1)));

    db.sql.exec('ALTER TABLE merge_all_prs DROP COLUMN head_ref');
    db.sql.close();
    db = new Db(dir);
    cfg = new SettingsStore(db);
    setRepo(cfg, 'acme/docs', { mergeAll: { ...mergeAll, noUpdateBranches: ['dev'] } });
    const merger = new MergeAll(gh, cfg, db);
    assert.equal(merger.record('acme/docs', 1)!.head_ref, null);

    await merger.refresh(open(pr(1)));
    assert.equal(calls.filter((c) => c.method === 'pulls.get').length, 2);
    assert.equal(merger.record('acme/docs', 1)!.head_ref, 'dev');
    assert.deepEqual(writes(), []);
    assert.equal(merger.page().prs[0].merge.note, 'Behind feature; not updated automatically for PRs into or from dev');
  });

  it('doesn\'t merge when the fresh read shows a new objection', async () => {
    const reviews: Record<number, unknown[]> = { 1: [review('alice', 'APPROVED')] };
    const { gh, writes } = fakeGitHub({ 1: {} }, reviews);
    const merger = new MergeAll(gh, cfg, db);
    // First seen while the wait is on, then someone asks for changes before it ends.
    setRepo(cfg, 'acme/docs', { dryRun: false, mergeAll: { enabled: true, method: 'rebase', excludeBranches: ['main'], delayMin: 60 } });
    await merger.refresh(open(pr(1)));
    reviews[1] = [review('alice', 'APPROVED'), review('bob', 'CHANGES_REQUESTED', 1)];
    setRepo(cfg, 'acme/docs', { dryRun: false, mergeAll: { enabled: true, method: 'rebase', excludeBranches: ['main'], delayMin: 0 } });
    await merger.refresh(open(pr(1)));
    assert.deepEqual(writes(), []);
    assert.equal(merger.record('acme/docs', 1)!.objections, '["bob"]');
  });

  it('records a failed merge and doesn\'t retry it straight away', async () => {
    const { gh, writes } = fakeGitHub({ 1: {} }, { 1: [review('alice', 'APPROVED')] }, { mergeFails: true });
    const merger = new MergeAll(gh, cfg, db);
    await merger.refresh(open(pr(1)));
    await merger.refresh(open(pr(1)));
    assert.equal(writes().length, 1);
    assert.equal(merger.page().prs[0].merge.status, 'failed');
    assert.match(merger.page().prs[0].merge.note, /Base branch was modified/);
  });

  it('skips drafts and excluded base branches without reading them', async () => {
    const { gh, calls } = fakeGitHub({ 1: {}, 2: {} }, {});
    await new MergeAll(gh, cfg, db).refresh(open(pr(1, { draft: true }), pr(2, { baseRef: 'main' })));
    assert.deepEqual(calls, []);
  });

  it('sends nothing to GitHub for a repo where it is off', async () => {
    setRepo(cfg, 'acme/docs', { mergeAll: { enabled: false, method: 'squash', excludeBranches: [], delayMin: 5 } });
    const { gh, calls } = fakeGitHub({ 1: {} }, { 1: [review('alice', 'APPROVED')] });
    await new MergeAll(gh, cfg, db).refresh(open(pr(1)));
    assert.deepEqual(calls, []);
  });

  it('never merges during a dry run', async () => {
    setRepo(cfg, 'acme/docs', { dryRun: true, mergeAll: { enabled: true, method: 'squash', excludeBranches: [], delayMin: 0 } });
    const { gh, writes } = fakeGitHub({ 1: {} }, { 1: [review('alice', 'APPROVED')] });
    await new MergeAll(gh, cfg, db).refresh(open(pr(1)));
    assert.deepEqual(writes(), []);
  });

  it('reads at most five PRs per check', async () => {
    const numbers = [1, 2, 3, 4, 5, 6, 7];
    const { gh, calls } = fakeGitHub(Object.fromEntries(numbers.map((n) => [n, {}])), {});
    await new MergeAll(gh, cfg, db).refresh(open(...numbers.map((n) => pr(n))));
    assert.equal(calls.filter((c) => c.method === 'pulls.get').length, 5);
  });

  it('records a PR that left the open list as merged or closed', async () => {
    const prs: Record<number, Record<string, unknown>> = { 1: {} };
    const { gh } = fakeGitHub(prs, {});
    const merger = new MergeAll(gh, cfg, db);
    await merger.refresh(open(pr(1)));
    prs[1] = { state: 'closed', merged: true, merged_by: { login: 'bob' } };
    await merger.refresh(open());
    assert.equal(merger.record('acme/docs', 1)!.state, 'merged');
    assert.deepEqual(merger.page().prs, [], 'only merges made here stay on the page');
  });

  it('a hold stops the merge until it is resumed', async () => {
    const { gh, writes } = fakeGitHub({ 1: {} }, { 1: [review('alice', 'APPROVED')] });
    const merger = new MergeAll(gh, cfg, db);
    setRepo(cfg, 'acme/docs', { dryRun: false, mergeAll: { enabled: true, method: 'rebase', excludeBranches: [], delayMin: 60 } });
    await merger.refresh(open(pr(1)));
    assert.equal(merger.setHold('acme/docs', 1, true), true);
    setRepo(cfg, 'acme/docs', { dryRun: false, mergeAll: { enabled: true, method: 'rebase', excludeBranches: [], delayMin: 0 } });
    await merger.refresh(open(pr(1)));
    assert.equal(merger.page().prs[0].merge.status, 'held');
    assert.deepEqual(writes(), []);
    merger.setHold('acme/docs', 1, false);
    await merger.refresh(open(pr(1)));
    assert.deepEqual(writes().map((c) => c.method), ['pulls.merge']);
  });
});
