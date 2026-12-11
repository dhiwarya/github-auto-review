import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { Db } from '../src/db.ts';
import type { GitHub } from '../src/github/client.ts';
import type { OpenPr } from '../src/github/watch.ts';
import { approvalSummary, fetchMergeAllPr, MergeAll, mergeAllPlan, type MergeAllRecord } from '../src/jobs/merge-all.ts';
import { MergeFirst } from '../src/jobs/merge-first.ts';
import { MergePause } from '../src/jobs/merge-pause.ts';
import { SettingsStore } from '../src/settings.ts';
import { setRepo } from './helpers.ts';

const HEAD = 'a'.repeat(40);
const NEW = 'd'.repeat(40);
const CREATED = '2025-01-01T00:00:00.000Z';
const UPDATED = '2025-01-02T00:00:00.000Z';
const HOUR = 3_600_000;
const minutesAgo = (m: number) => new Date(Date.now() - m * 60_000).toISOString();
const review = (login: string, state: string, minutes = 30, type?: string) => ({ user: { login, type }, state, submitted_at: minutesAgo(minutes) });
const users = (...logins: string[]) => logins.map((login) => ({ login }));
const comment = (login: string, created_at: string, type?: string) => ({ user: { login, type }, created_at });

describe('who approved, by the majority rule', () => {
  it('approves when more than half of the reviewers approved', () => {
    const s = approvalSummary([review('alice', 'APPROVED'), review('bob', 'APPROVED')], users('carol'), [], 'author');
    assert.deepEqual(s.approvals, ['alice', 'bob']);
    assert.deepEqual(s.pending, ['carol']);
    assert.equal(s.approved, true);
  });

  it('half is not a majority, and a requested team counts as one reviewer', () => {
    assert.equal(approvalSummary([review('alice', 'APPROVED')], users('bob'), [], 'author').approved, false);
    const s = approvalSummary([review('alice', 'APPROVED'), review('bob', 'APPROVED')], users('carol'), ['docs'], 'author');
    assert.deepEqual(s.pending, ['carol', 'team:docs']);
    assert.equal(s.approved, false, '2 of 4');
  });

  it('one approval with nobody else requested is a majority', () => {
    assert.equal(approvalSummary([review('alice', 'APPROVED')], [], [], 'author').approved, true);
    assert.equal(approvalSummary([], [], [], 'author').approved, false, 'nobody approved');
  });

  it('counts a majority separately from standing change requests', () => {
    const s = approvalSummary([review('alice', 'APPROVED'), review('bob', 'APPROVED'), review('carol', 'CHANGES_REQUESTED')], [], [], 'author');
    assert.deepEqual(s.objections, ['carol']);
    assert.equal(s.approved, true);
  });

  it('keeps an approval after a comment and counts a dismissed reviewer as pending', () => {
    const s = approvalSummary([
      review('alice', 'CHANGES_REQUESTED', 60),
      review('alice', 'APPROVED', 20),
      review('alice', 'COMMENTED', 10),
      review('bob', 'APPROVED', 50),
      review('bob', 'DISMISSED', 40),
    ], [], [], 'author');
    assert.deepEqual(s.approvals, ['alice']);
    assert.deepEqual(s.objections, []);
    assert.deepEqual(s.pending, ['bob']);
    assert.equal(s.approved, false);
  });

  it('ignores the author, and someone asked to review again is pending', () => {
    const s = approvalSummary([review('Author', 'APPROVED'), review('alice', 'APPROVED'), review('bob', 'APPROVED')], users('bob', 'author'), [], 'author');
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
  activity_at: minutesAgo(30), mine: 0, checked_at: new Date().toISOString(), hold: 0, note: null, failed_sha: null, failed_at: null, updated_from_sha: null, merged_at: null,
  merged_by: null, merged_by_app: 0, unresolved_threads: null, threads_cleared_sha: null, ...over,
});
const on: Parameters<typeof mergeAllPlan>[1] = {
  dryRun: false, mergeAll: { enabled: true, method: 'squash', excludeBranches: ['main', 'dev'], noUpdateBranches: [], delayMin: 5, quietHours: 48, ignoreFailingChecks: false, resolveThreads: true },
};
const plan = (over: Partial<MergeAllRecord> = {}, s = on) => mergeAllPlan(record(over), s);

describe('what the merger does with a PR', () => {
  it('holds open PRs during the global pause and preserves closed and merged plans', () => {
    const now = Date.now();
    const paused = { paused: true };
    assert.deepEqual(mergeAllPlan(record({ base_ref: 'main', mergeable_state: 'behind' }), on, now, paused), {
      status: 'held', note: 'Auto-merge is paused', at: null, go: false, action: null,
    });
    for (const state of ['merged', 'closed'] as const) {
      const ended = record({ state });
      assert.deepEqual(mergeAllPlan(ended, on, now, paused), mergeAllPlan(ended, on, now));
    }
    assert.equal(mergeAllPlan(record({ mergeable_state: 'behind' }), on, now, { paused: false }).action, 'update');
    assert.equal(mergeAllPlan(record(), on, now, { paused: false }).action, 'merge');
  });

  it('orders the head, second PR, and unqueued PRs before considering merges or branch updates', () => {
    const now = Date.now();
    const head = { number: 2, expires_at: new Date(now + 2 * HOUR).toISOString() };
    const second = { number: 3, expires_at: new Date(now + HOUR).toISOString() };
    const queue = [head, second];
    assert.deepEqual(mergeAllPlan(record({ number: second.number, mergeable_state: 'behind' }), on, now, { queue }), {
      status: 'waiting', note: 'Waiting for #2 to merge first into feature (2nd in line)', at: head.expires_at, go: false, action: null,
    });
    assert.deepEqual(mergeAllPlan(record({ mergeable_state: 'behind' }), on, now, { queue }), {
      status: 'waiting', note: 'Waiting for #2, #3 to merge first into feature', at: second.expires_at, go: false, action: null,
    });
    assert.deepEqual(mergeAllPlan(record({ number: head.number }), on, now, { queue }), mergeAllPlan(record({ number: head.number }), on, now));
    assert.equal(mergeAllPlan(record({ mergeable_state: 'behind' }), on, now).action, 'update');
  });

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
    const activity_at = minutesAgo(60 * 72);
    const objected = plan({ approvals: '["alice","carol"]', objections: '["bob"]', activity_at });
    assert.deepEqual([objected.status, objected.note], ['blocked', '@bob requested changes']);
    const half = plan({ pending: '["bob"]', activity_at });
    assert.deepEqual([half.status, half.note], ['none', '1 of 2 approved']);
    assert.equal(plan({ approvals: '[]' }).note, 'No approvals yet');
  });

  it('waits for every reviewer when the quiet period is disabled', () => {
    const settings = { ...on, mergeAll: { ...on.mergeAll, quietHours: 0 } };
    assert.deepEqual(plan({ approvals: '["alice","bob"]', pending: '["carol"]', activity_at: minutesAgo(60 * 900) }, settings), {
      status: 'waiting', note: 'Waiting for @carol to approve', at: null, go: false, action: null,
    });
  });

  it('waits for GitHub: conflicts, checks, and an unknown state', () => {
    assert.equal(plan({ mergeable_state: 'dirty' }).status, 'blocked');
    assert.equal(plan({ mergeable_state: 'blocked' }).note, 'Waiting for required checks or reviews');
    assert.deepEqual(plan({ mergeable_state: 'unstable' }), { status: 'waiting', note: 'Some checks are failing or still running', at: null, go: false, action: null });
    assert.equal(plan({ mergeable_state: null }).go, false);
  });

  it('resolves open conversations only when blocked and otherwise ready', () => {
    const blocked = { mergeable_state: 'blocked', unresolved_threads: 1 };
    const waiting = { status: 'waiting', note: 'Waiting for required checks or reviews', at: null, go: false, action: null };
    assert.deepEqual(plan(blocked), { status: 'waiting', note: 'Resolving 1 open conversation', at: null, go: true, action: 'resolve' });
    assert.equal(plan({ ...blocked, unresolved_threads: 2, threads_cleared_sha: NEW }).note, 'Resolving 2 open conversations');
    assert.deepEqual(plan({ ...blocked, threads_cleared_sha: HEAD }), waiting);
    assert.deepEqual(plan(blocked, { ...on, mergeAll: { ...on.mergeAll, resolveThreads: false } }), waiting);
    assert.equal(plan({ ...blocked, mergeable_state: 'clean' }).action, 'merge');

    for (const over of [
      { hold: 1 }, { draft: 1 }, { pending: '["bob"]' }, { objections: '["bob"]' }, { approved_at: minutesAgo(1) },
      { approvals: '["alice","bob"]', pending: '["carol"]' }, { mine: 1 },
    ]) {
      assert.equal(plan({ ...blocked, ...over }).action, null);
    }
    assert.equal(plan(blocked, { ...on, dryRun: true }).action, null);
    const now = Date.now();
    for (const context of [{ paused: true }, { reviewing: true }, { queue: [{ number: 2, expires_at: new Date(now + HOUR).toISOString() }] }]) {
      assert.equal(mergeAllPlan(record(blocked), on, now, context).action, null);
    }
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

type Comments = Record<number, ReturnType<typeof comment>[]>;
const thread = (id: string, login: string, isResolved = false) => ({ id, isResolved, comments: { nodes: [{ author: { login } }] } });
type FakeGitHubOptions = {
  behindBy?: number | (() => number | Promise<number>);
  mergeFails?: boolean;
  conversation?: Comments;
  threads?: Comments;
  reviewThreads?: ReturnType<typeof thread>[];
  listThreadError?: Error;
  resolveError?: (id: string) => Error | undefined;
};

// GitHub for some PRs. Every call is recorded, so a test can prove nothing else was written.
function fakeGitHub(prs: Record<number, Record<string, unknown>>, reviews: Record<number, unknown[]>, options: FakeGitHubOptions = {}) {
  const { behindBy = 0, mergeFails = false, conversation = {}, threads = {}, reviewThreads = [], listThreadError, resolveError } = options;
  const calls: { method: string; args: Record<string, unknown> }[] = [];
  const data = (n: number) => ({
    title: `PR ${n}`, html_url: `https://github.com/acme/docs/pull/${n}`, user: { login: 'author' }, draft: false, state: 'open', merged: false,
    head: { sha: HEAD, ref: `b${n}` }, base: { ref: 'feature', repo: { full_name: 'acme/docs' } }, requested_reviewers: [], requested_teams: [],
    mergeable_state: 'clean', created_at: CREATED, updated_at: UPDATED, merged_at: null, merged_by: null, ...prs[n],
  });
  const handlers: Record<string, (args: Record<string, unknown>) => unknown> = {
    'pulls.get': (a) => ({ data: data(a.pull_number as number) }),
    'pulls.list': (a) => ({ data: Object.keys(prs).map((n) => ({ ...data(Number(n)), number: Number(n) })).filter((p) => p.state === 'open' && p.base.ref === a.base) }),
    'pulls.listReviews': (a) => ({ data: reviews[a.pull_number as number] ?? [] }),
    'issues.listComments': (a) => ({ data: conversation[a.issue_number as number] ?? [] }),
    'pulls.listReviewComments': (a) => ({ data: threads[a.pull_number as number] ?? [] }),
    'repos.compareCommitsWithBasehead': async () => ({ data: { behind_by: typeof behindBy === 'function' ? await behindBy() : behindBy } }),
    'repos.createCommitStatus': () => { throw Object.assign(new Error('Forbidden'), { status: 403 }); },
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
      graphql: async (query: string, args: Record<string, unknown>) => {
        if (query.includes('resolveReviewThread')) {
          calls.push({ method: 'resolveReviewThread', args });
          const error = resolveError?.(String(args.id));
          if (error) throw error;
          reviewThreads.find((t) => t.id === args.id)!.isResolved = true;
          return {};
        }
        assert.match(query, /reviewThreads\(first: 100/);
        calls.push({ method: 'listReviewThreads', args });
        if (listThreadError) throw listThreadError;
        return { repository: { pullRequest: { reviewThreads: { nodes: reviewThreads, pageInfo: { hasNextPage: false } } } } };
      },
    },
  } as unknown as GitHub;
  const writes = () => calls.filter((c) => !['pulls.get', 'pulls.list', 'pulls.listReviews', 'issues.listComments', 'pulls.listReviewComments', 'repos.compareCommitsWithBasehead', 'listReviewThreads'].includes(c.method));
  return { gh, calls, writes };
}

describe('merging approved PRs in a repo', () => {
  let dir: string;
  let db: Db;
  let cfg: SettingsStore;
  const pr = (number: number, over: Partial<OpenPr> = {}): OpenPr => ({
    repo: 'acme/docs', number, title: `PR ${number}`, url: 'u', author: 'author', draft: false, headSha: HEAD, baseRef: 'feature', requestedReviewers: [], updatedAt: UPDATED, ...over,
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

  for (const [behind, action] of [[0, 'merge'], [1, 'updateBranch']] as const) {
    it(`skips ${action} if paused during the branch comparison and allows it after continuing`, async () => {
      const pause = new MergePause(db);
      let comparisons = 0;
      const { gh, writes } = fakeGitHub({ 1: {} }, { 1: [review('alice', 'APPROVED')] }, {
        behindBy: () => {
          if (++comparisons === 1) pause.set(true, '@owner');
          return behind;
        },
      });
      const merger = new MergeAll(gh, cfg, db);
      await merger.refresh(open(pr(1)));
      assert.equal(comparisons, 1);
      assert.deepEqual(writes(), []);
      assert.deepEqual(merger.page().prs[0].merge, { status: 'held', note: 'Auto-merge is paused', at: null });
      pause.set(false, '@owner');
      await merger.refresh(open(pr(1)));
      assert.deepEqual(writes().map((write) => write.method), [`pulls.${action}`]);
    });
  }

  it('skips periodic mergeability reads while paused', async (t) => {
    const now = Date.parse('2026-01-01T00:00:00.000Z');
    t.mock.timers.enable({ apis: ['Date'], now });
    const { gh, calls } = fakeGitHub({ 1: { mergeable_state: 'blocked' } }, { 1: [review('alice', 'APPROVED')] });
    const merger = new MergeAll(gh, cfg, db);
    const listed = open(pr(1));
    await merger.refresh(listed);
    const pause = new MergePause(db);
    pause.set(true, '@owner');
    t.mock.timers.setTime(now + 3 * 60_000);
    await merger.refresh(listed);
    assert.equal(calls.filter((call) => call.method === 'pulls.get').length, 1);
    pause.set(false, '@owner');
    await merger.refresh(listed);
    assert.equal(calls.filter((call) => call.method === 'pulls.get').length, 2);
  });

  it('rechecks a merge-first request that arrives during the branch comparison', async () => {
    assert.ok(cfg.update({ ...cfg.all, schedule: { ...cfg.schedule, mergeQueueBranches: ['feature'] } }).ok);
    let markFirst: () => Promise<unknown>;
    const { gh, writes } = fakeGitHub({ 1: {}, 2: {} }, { 1: [review('alice', 'APPROVED')] }, {
      behindBy: async () => { await markFirst(); return 1; },
    });
    const mergeFirst = new MergeFirst(gh, cfg, db);
    markFirst = () => mergeFirst.request({ repo: 'acme/docs', number: 2, by: 'alice@example.com' });
    const merger = new MergeAll(gh, cfg, db, mergeFirst);
    await merger.refresh(open(pr(1), pr(2)));
    assert.deepEqual(writes().map((w) => w.method), ['repos.createCommitStatus']);
    assert.ok(mergeFirst.statusError);
    assert.equal(merger.page().prs.find((p) => p.number === 1)?.merge.note, 'Waiting for #2 to merge first into feature');
  });

  it('merges the checked commit with the repo\'s method, and writes nothing else to GitHub', async () => {
    const { gh, writes } = fakeGitHub({ 1: {} }, { 1: [review('alice', 'APPROVED'), review('bob', 'APPROVED')] });
    const merger = new MergeAll(gh, cfg, db);
    await merger.refresh(open(pr(1)));
    assert.deepEqual(writes(), [{ method: 'pulls.merge', args: { owner: 'acme', repo: 'docs', pull_number: 1, sha: HEAD, merge_method: 'rebase' } }]);
    const row = merger.record('acme/docs', 1)!;
    assert.equal(row.state, 'merged');
    assert.equal(row.merged_by_app, 1);
    assert.equal(merger.page().prs[0].merge.note, 'Merged by auto-merge (rebase)');
  });

  it('resolves all open conversations, then merges on a later refresh', async (t) => {
    const now = Date.now();
    t.mock.timers.enable({ apis: ['Date'], now });
    const prs = { 1: { mergeable_state: 'blocked' } };
    const { gh, writes } = fakeGitHub(prs, { 1: [review('alice', 'APPROVED')] }, {
      reviewThreads: [thread('other', 'alice'), thread('owner', 'me'), thread('closed', 'bob', true)],
    });
    const merger = new MergeAll(gh, cfg, db);
    await merger.refresh(open(pr(1)));
    assert.deepEqual(writes().map((w) => [w.method, w.args.id]), [['resolveReviewThread', 'other'], ['resolveReviewThread', 'owner']]);
    assert.equal(merger.record('acme/docs', 1)?.unresolved_threads, 2);
    assert.equal(merger.record('acme/docs', 1)?.threads_cleared_sha, HEAD);
    assert.equal(merger.record('acme/docs', 1)?.note, 'Resolved 2 open conversations so it can merge');

    prs[1].mergeable_state = 'clean';
    t.mock.timers.setTime(now + 2 * 60_000);
    await merger.refresh(open(pr(1)));
    assert.equal(writes().at(-1)?.method, 'pulls.merge');
    assert.equal(merger.record('acme/docs', 1)?.unresolved_threads, null);
  });

  it('records partial conversation resolution and does not retry that head', async () => {
    const { gh, writes } = fakeGitHub({ 1: { mergeable_state: 'blocked' } }, { 1: [review('alice', 'APPROVED')] }, {
      reviewThreads: [thread('fail', 'alice'), thread('ok', 'bob')],
      resolveError: (id) => id === 'fail' ? new Error('Permission denied') : undefined,
    });
    const merger = new MergeAll(gh, cfg, db);
    await merger.refresh(open(pr(1)));
    const row = merger.record('acme/docs', 1)!;
    assert.equal(row.threads_cleared_sha, HEAD);
    assert.equal(row.failed_sha, HEAD);
    assert.match(row.note!, /Couldn't resolve conversations: Permission denied/);
    assert.match(row.note!, /Resolved 1 open conversation so it can merge/);
    merger.setHold('acme/docs', 1, false);
    await merger.refresh(open(pr(1)));
    assert.deepEqual(writes().map((w) => [w.method, w.args.id]), [['resolveReviewThread', 'fail'], ['resolveReviewThread', 'ok']]);
  });

  it('propagates a conversation resolution rate limit without recording the head', async () => {
    const error = Object.assign(new Error('Too many requests'), { status: 429 });
    const { gh } = fakeGitHub({ 1: { mergeable_state: 'blocked' } }, { 1: [review('alice', 'APPROVED')] }, {
      reviewThreads: [thread('other', 'alice')], resolveError: () => error,
    });
    const merger = new MergeAll(gh, cfg, db);
    await assert.rejects(merger.refresh(open(pr(1))), (err) => err === error);
    assert.equal(merger.record('acme/docs', 1)?.threads_cleared_sha, null);
  });

  it('looks up conversations only for an open, blocked PR and tolerates a failed lookup', async () => {
    const prs = { 1: { mergeable_state: 'blocked', state: 'closed' } };
    const error = new Error('Permission denied');
    const { gh, calls } = fakeGitHub(prs, {}, { listThreadError: error });
    assert.equal((await fetchMergeAllPr(gh, 'acme/docs', 1)).unresolved_threads, null);
    assert.ok(!calls.some((c) => c.method === 'listReviewThreads'));
    prs[1].state = 'open';
    assert.equal((await fetchMergeAllPr(gh, 'acme/docs', 1)).unresolved_threads, null);
    assert.equal(calls.filter((c) => c.method === 'listReviewThreads').length, 1);
    Object.assign(error, { status: 429 });
    await assert.rejects(fetchMergeAllPr(gh, 'acme/docs', 1), (err) => err === error);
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

  it('merges only after the latest approval delay when everyone approves', async (t) => {
    const now = Date.parse('2025-02-01T12:00:00Z');
    t.mock.timers.enable({ apis: ['Date'], now });
    const { gh, writes } = fakeGitHub({ 1: {} }, { 1: [review('alice', 'APPROVED'), review('bob', 'APPROVED', 2)] });
    const merger = new MergeAll(gh, cfg, db);
    await merger.refresh(open(pr(1)));
    assert.deepEqual(writes(), []);
    assert.equal(merger.page().prs[0].merge.note, 'Merges after the wait');
    t.mock.timers.setTime(now + 3 * 60_000);
    await merger.refresh(open(pr(1)));
    assert.deepEqual(writes().map((c) => c.method), ['pulls.merge']);
  });

  it('leaves a PR to your own auto-merge after a request or a commented review', async () => {
    const prs = { 1: { requested_reviewers: users('alice', 'ME'), updated_at: UPDATED } };
    const reviews: Record<number, unknown[]> = { 1: [] };
    const { gh, writes } = fakeGitHub(prs, reviews);
    const merger = new MergeAll(gh, cfg, db);
    await merger.refresh(open(pr(1)));
    const note = "You're a reviewer: it merges through your own auto-merge once you approve";
    assert.equal(merger.page().prs[0].merge.note, note);

    prs[1].requested_reviewers = [];
    reviews[1] = [review('alice', 'APPROVED'), review('me', 'COMMENTED')];
    prs[1].updated_at = minutesAgo(1);
    await merger.refresh(open(pr(1, { updatedAt: prs[1].updated_at })));
    assert.equal(merger.record('acme/docs', 1)?.mine, 1);
    assert.deepEqual(merger.page().prs[0].pending, ['me']);
    assert.equal(merger.page().prs[0].merge.note, note);
    assert.deepEqual(writes(), []);
  });

  it('counts a commenter toward the total and waits for a majority to stay quiet', async (t) => {
    const now = Date.parse('2025-02-01T12:00:00Z');
    t.mock.timers.enable({ apis: ['Date'], now });
    const prs: Record<number, Record<string, unknown>> = { 1: {} };
    const reviews = { 1: [review('alice', 'APPROVED'), review('carol', 'COMMENTED', 10)] };
    const conversation: Comments = { 1: [] };
    const { gh, calls, writes } = fakeGitHub(prs, reviews, { conversation });
    const merger = new MergeAll(gh, cfg, db);
    await merger.refresh(open(pr(1)));
    assert.deepEqual(merger.page().prs[0].pending, ['carol']);
    assert.deepEqual(merger.page().prs[0].merge, { status: 'none', note: '1 of 2 approved', at: null });

    const updatedAt = new Date(now).toISOString();
    prs[1].updated_at = updatedAt;
    reviews[1].push(review('bob', 'APPROVED', 0));
    const openPrs = open(pr(1, { updatedAt }));
    await merger.refresh(openPrs);
    const deadline = now + 48 * HOUR;
    assert.equal(merger.page().prs[0].approved, true);
    assert.deepEqual(merger.page().prs[0].merge, {
      status: 'waiting', note: 'Waiting for @carol to approve, or 48 hours without activity', at: new Date(deadline).toISOString(),
    });

    t.mock.timers.setTime(deadline - 1);
    await merger.refresh(openPrs);
    assert.deepEqual(writes(), []);
    assert.equal(calls.filter((c) => c.method === 'pulls.get').length, 2, 'no periodic read during the quiet wait');

    // The open list hasn't changed, but a fresh read at the deadline finds a new comment.
    const commentAt = new Date(deadline - 1000).toISOString();
    conversation[1].push(comment('author', commentAt));
    t.mock.timers.setTime(deadline);
    await merger.refresh(openPrs);
    assert.deepEqual(writes(), []);
    assert.equal(merger.record('acme/docs', 1)?.activity_at, commentAt);

    t.mock.timers.setTime(Date.parse(commentAt) + 48 * HOUR);
    await merger.refresh(openPrs);
    assert.equal(calls.filter((c) => c.method === 'pulls.get').length, 4);
    assert.deepEqual(writes().map((c) => c.method), ['pulls.merge']);
  });

  it('advances activity for reviews, both kinds of comments, and a new head', async (t) => {
    const now = Date.parse('2025-02-01T12:00:00Z');
    t.mock.timers.enable({ apis: ['Date'], now });
    const prs: Record<number, Record<string, unknown>> = { 1: {} };
    const reviews: Record<number, unknown[]> = { 1: [] };
    const conversation: Comments = { 1: [] };
    const threads: Comments = { 1: [] };
    const { gh, calls } = fakeGitHub(prs, reviews, { conversation, threads });
    const merger = new MergeAll(gh, cfg, db);
    const activity = () => merger.record('acme/docs', 1)?.activity_at;
    await merger.refresh(open(pr(1)));
    assert.equal(activity(), UPDATED);
    assert.equal(calls.find((c) => c.method === 'issues.listComments')?.args.since, CREATED);

    const reviewAt = new Date(now - 3 * HOUR).toISOString();
    const conversationAt = new Date(now - 2 * HOUR).toISOString();
    const threadAt = new Date(now - HOUR).toISOString();
    reviews[1].push({ user: { login: 'alice' }, state: 'COMMENTED', submitted_at: reviewAt });
    prs[1].updated_at = reviewAt;
    await merger.refresh(open(pr(1, { updatedAt: reviewAt })));
    assert.equal(activity(), reviewAt);

    conversation[1].push(comment('author', conversationAt));
    prs[1].updated_at = conversationAt;
    await merger.refresh(open(pr(1, { updatedAt: conversationAt })));
    assert.equal(activity(), conversationAt);
    assert.deepEqual(merger.page().prs[0].pending, ['alice']);

    threads[1].push(comment('bob', threadAt));
    prs[1].updated_at = threadAt;
    await merger.refresh(open(pr(1, { updatedAt: threadAt })));
    assert.equal(activity(), threadAt);
    assert.deepEqual(calls.filter((c) => c.method === 'pulls.listReviewComments').at(-1)?.args, {
      owner: 'acme', repo: 'docs', pull_number: 1, since: conversationAt, sort: 'created', direction: 'desc', per_page: 100,
    });

    prs[1].head = { sha: NEW, ref: 'feature/x' };
    await merger.refresh(open(pr(1, { updatedAt: threadAt, headSha: NEW })));
    assert.equal(activity(), new Date(now).toISOString());
  });

  it('ignores bot reviews and comments when counting reviewers and activity', async () => {
    const human = review('alice', 'COMMENTED', 20);
    const prs = { 1: { updated_at: UPDATED, requested_reviewers: [...users('checks[bot]'), { login: 'ci', type: 'Bot' }] } };
    const reviews = { 1: [human] };
    const conversation: Comments = { 1: [] };
    const threads: Comments = { 1: [] };
    const { gh } = fakeGitHub(prs, reviews, { conversation, threads });
    const merger = new MergeAll(gh, cfg, db);
    await merger.refresh(open(pr(1)));

    reviews[1].push(review('checks[bot]', 'APPROVED', 10), review('ci', 'CHANGES_REQUESTED', 10, 'Bot'));
    const updatedAt = minutesAgo(1);
    conversation[1].push(comment('ci', updatedAt, 'Bot'));
    threads[1].push(comment('checks[bot]', updatedAt));
    prs[1].updated_at = updatedAt;
    await merger.refresh(open(pr(1, { updatedAt })));
    assert.equal(merger.record('acme/docs', 1)?.activity_at, human.submitted_at);
    const [row] = merger.page().prs;
    assert.deepEqual([row.approvals, row.objections, row.pending], [[], [], ['alice']]);
  });

  it('backfills legacy activity from the PR updated time on its next read', async () => {
    const { gh, calls } = fakeGitHub({ 1: {} }, {});
    const merger = new MergeAll(gh, cfg, db);
    await merger.refresh(open(pr(1)));
    db.run('UPDATE merge_all_prs SET activity_at = NULL');
    await merger.refresh(open(pr(1)));
    assert.equal(merger.record('acme/docs', 1)?.activity_at, UPDATED);
    assert.deepEqual(calls.filter((c) => c.method === 'issues.listComments').map((c) => c.args.since), [CREATED, CREATED]);
  });

  it('waits for queued and running Auto Reviewer jobs', async () => {
    const job = db.insertJob({
      repo: 'acme/docs', pr_number: 1, pr_title: 'PR 1', pr_url: 'u', author: 'author', head_sha: HEAD, base_sha: NEW,
      since_sha: null, mode: 'publish', source: 'request', dry_run: 0, state: 'queued', additions: 1, deletions: 0, changed_files: 1,
    });
    let restartOnCompare = true;
    const { gh, writes } = fakeGitHub({ 1: {} }, { 1: [review('alice', 'APPROVED')] }, {
      behindBy: () => {
        if (restartOnCompare) db.setState(job.id, 'running');
        return 0;
      },
    });
    const merger = new MergeAll(gh, cfg, db);
    for (const state of ['queued', 'running'] as const) {
      db.setState(job.id, state);
      await merger.refresh(open(pr(1)));
      assert.deepEqual(merger.page().prs[0].merge, { status: 'waiting', note: 'Auto Reviewer is reviewing it', at: null });
      assert.deepEqual(writes(), []);
    }
    db.setState(job.id, 'done');
    await merger.refresh(open(pr(1)));
    assert.equal(merger.page().prs[0].merge.note, 'Auto Reviewer is reviewing it');
    assert.deepEqual(writes(), []);

    restartOnCompare = false;
    db.setState(job.id, 'done');
    await merger.refresh(open(pr(1)));
    assert.deepEqual(writes().map((c) => c.method), ['pulls.merge']);
  });

  it('updates a branch GitHub calls behind, and merges only on a later check', async () => {
    const prs = { 1: { mergeable_state: 'behind' } as Record<string, unknown> };
    const { gh, writes } = fakeGitHub(prs, { 1: [review('alice', 'APPROVED')] });
    const merger = new MergeAll(gh, cfg, db);
    await merger.refresh(open(pr(1)));
    assert.deepEqual(writes().map((c) => c.method), ['pulls.updateBranch']);
    assert.deepEqual(writes()[0].args, { owner: 'acme', repo: 'docs', pull_number: 1, expected_head_sha: HEAD });
    assert.equal(merger.record('acme/docs', 1)!.updated_from_sha, HEAD);
    const activity = merger.record('acme/docs', 1)!.activity_at;

    // The update is a new commit; checks run, then GitHub allows the merge.
    await merger.refresh(open(pr(1, { headSha: NEW, updatedAt: 't2' })));
    assert.equal(writes().length, 1, 'checks are still running');
    assert.equal(merger.record('acme/docs', 1)!.activity_at, activity, 'the merger’s own update is not activity');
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
