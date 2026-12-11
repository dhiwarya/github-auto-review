import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { bus } from '../src/bus.ts';
import { Db } from '../src/db.ts';
import type { GitHub } from '../src/github/client.ts';
import type { OpenPr } from '../src/github/watch.ts';
import { MergeFirst } from '../src/jobs/merge-first.ts';
import { MergePause } from '../src/jobs/merge-pause.ts';
import { Poller } from '../src/jobs/poller.ts';
import { branchExcluded, fetchPr, mergePlan, PrTracker, type PrRecord } from '../src/jobs/prs.ts';
import { SettingsStore } from '../src/settings.ts';
import { RepoSchema } from '../src/settings-schema.ts';
import type { StreamMessage } from '../src/types.ts';
import { setRepo } from './helpers.ts';

const HEAD = 'a'.repeat(40);
const OLD = 'c'.repeat(40);
const minutesAgo = (m: number) => new Date(Date.now() - m * 60_000).toISOString();

const record = (over: Partial<PrRecord> = {}): PrRecord => ({
  repo: 'acme/api', number: 1, title: 'Fix', url: 'u', author: 'author', state: 'open', draft: 0, head_sha: HEAD, head_ref: 'fix', head_repo: 'acme/api',
  base_ref: 'main', my_review: 'APPROVED', my_review_sha: HEAD, my_review_at: minutesAgo(30), my_pending: 0, changes_by: '[]', approved_by: '[]',
  mergeable_state: 'clean', gh_updated_at: 't1', checked_at: new Date().toISOString(), merged_at: null, merged_by: null, hold: 0, merge_note: null,
  merge_failed_sha: null, merge_failed_at: null, threads_resolved_sha: null, unresolved_threads: null, threads_cleared_sha: null, ...over,
});
const on: Parameters<typeof mergePlan>[1] = {
  enabled: true, dryRun: false, merge: { enabled: true, method: 'squash', delayMin: 10, deleteBranch: false, excludeBranches: [], ignoreFailingChecks: false, keepBranches: ['main', 'master', 'dev'], resolveThreads: true },
};
const plan = (over: Partial<PrRecord> = {}, s = on) => mergePlan(record(over), s, 'me');

describe('when auto-merge merges', () => {
  it('holds open PRs during the global pause and preserves closed and merged plans', () => {
    const now = Date.now();
    const paused = { paused: true };
    assert.deepEqual(mergePlan(record({ hold: 1 }), on, 'me', now, paused), {
      status: 'held', note: 'Auto-merge is paused', at: null, go: false,
    });
    for (const state of ['merged', 'closed'] as const) {
      const ended = record({ state });
      assert.deepEqual(mergePlan(ended, on, 'me', now, paused), mergePlan(ended, on, 'me', now));
    }
    assert.equal(mergePlan(record(), on, 'me', now, { paused: false }).go, true);
  });

  it('orders the head, second PR, and unqueued PRs while leaving the head eligible', () => {
    const now = Date.now();
    const head = { number: 2, expires_at: new Date(now + 7200_000).toISOString() };
    const second = { number: 3, expires_at: new Date(now + 3600_000).toISOString() };
    const queue = [head, second];
    assert.deepEqual(mergePlan(record({ number: second.number }), on, 'me', now, { queue }), {
      status: 'waiting', note: 'Waiting for #2 to merge first into main (2nd in line)', at: head.expires_at, go: false,
    });
    assert.deepEqual(mergePlan(record(), on, 'me', now, { queue }), {
      status: 'waiting', note: 'Waiting for #2, #3 to merge first into main', at: second.expires_at, go: false,
    });
    assert.deepEqual(mergePlan(record({ number: head.number }), on, 'me', now, { queue }), mergePlan(record({ number: head.number }), on, 'me', now));
    assert.equal(mergePlan(record(), on, 'me', now).go, true);
  });

  it('merges an approved, mergeable PR once the wait is over', () => {
    assert.deepEqual(plan(), { status: 'waiting', note: 'Merging', at: null, go: true });
    const waiting = plan({ my_review_at: minutesAgo(3) });
    assert.equal(waiting.go, false);
    assert.equal(waiting.status, 'waiting');
    assert.ok(Date.parse(waiting.at!) > Date.now(), 'says when it will merge');
    assert.equal(plan({ mergeable_state: 'has_hooks' }).go, true);
  });

  it('excludes main and dev by default and still merges into feature branches', () => {
    const settings = RepoSchema.parse({ repo: 'acme/api', dryRun: false, merge: { enabled: true } });
    for (const base_ref of ['main', 'dev']) {
      assert.deepEqual(plan({ base_ref }, settings), { status: 'off', note: `Auto-merge is off for PRs into ${base_ref}`, at: null, go: false });
    }
    assert.deepEqual(plan({ base_ref: 'feature/x' }, settings), { status: 'waiting', note: 'Merging', at: null, go: true });
  });

  it('allows merging into main when the exclusion list is empty', () => {
    const settings = RepoSchema.parse({ repo: 'acme/api', dryRun: false, merge: { enabled: true, excludeBranches: [] } });
    assert.deepEqual(plan({ base_ref: 'main' }, settings), { status: 'waiting', note: 'Merging', at: null, go: true });
  });

  it('matches branch patterns case-sensitively', () => {
    const settings = { ...on, merge: { ...on.merge, excludeBranches: ['release/*'] } };
    assert.deepEqual(plan({ base_ref: 'release/1.2' }, settings), { status: 'off', note: 'Auto-merge is off for PRs into release/1.2', at: null, go: false });
    assert.equal(plan({ base_ref: 'release' }, settings).go, true);
    assert.equal(plan({ base_ref: 'Release/1.2' }, settings).go, true);
  });

  it('does not exclude a PR with an empty base branch', () => {
    assert.equal(branchExcluded('', ['main']), false);
  });

  it('never merges when it is off, a dry run, held, or not approved on the latest commit', () => {
    assert.equal(plan({}, { ...on, merge: { ...on.merge, enabled: false } }).status, 'off');
    assert.deepEqual(plan({}, { ...on, dryRun: true }), { status: 'off', note: 'Not during a dry run', at: null, go: false });
    assert.equal(plan({}, { ...on, enabled: false }).status, 'off');
    assert.equal(plan({ hold: 1 }).status, 'held');
    assert.equal(plan({ my_review: 'COMMENTED' }).note, 'Needs your approval');
    assert.equal(plan({ my_review: 'CHANGES_REQUESTED' }).status, 'none');
    assert.deepEqual(plan({ my_review_sha: OLD }), { status: 'blocked', note: 'New commits since your approval', at: null, go: false });
    assert.equal(plan({ draft: 1 }).note, 'The PR is a draft');
  });

  it('waits for GitHub, and says what is in the way', () => {
    assert.equal(plan({ changes_by: '["lead"]' }).note, '@lead requested changes');
    assert.equal(plan({ mergeable_state: 'dirty' }).note, 'Has merge conflicts');
    assert.equal(plan({ mergeable_state: 'behind' }).status, 'blocked');
    assert.deepEqual(plan({ mergeable_state: 'blocked' }), { status: 'waiting', note: 'Waiting for required checks or reviews', at: null, go: false });
    assert.deepEqual(plan({ mergeable_state: 'unstable' }), { status: 'waiting', note: 'Some checks are failing or still running', at: null, go: false });
    assert.equal(plan({ mergeable_state: 'unknown' }).go, false);
    assert.equal(plan({ mergeable_state: null }).go, false);
  });

  it('resolves blocked conversations only after the PR passes the other merge gates', () => {
    const blocked = { mergeable_state: 'blocked', unresolved_threads: 2 };
    const waiting = { status: 'waiting', note: 'Waiting for required checks or reviews', at: null, go: false };
    assert.deepEqual(plan(blocked), { status: 'waiting', note: 'Resolving 2 open conversations', at: null, go: false, action: 'resolve' });
    assert.equal(plan({ ...blocked, unresolved_threads: 1, threads_cleared_sha: OLD }).note, 'Resolving 1 open conversation');
    assert.deepEqual(plan({ ...blocked, threads_cleared_sha: HEAD }), waiting);
    assert.deepEqual(plan(blocked, { ...on, merge: { ...on.merge, resolveThreads: false } }), waiting);
    assert.deepEqual(plan({ ...blocked, mergeable_state: 'clean' }), plan());

    for (const over of [
      { hold: 1 }, { draft: 1 }, { my_review: null }, { my_review_sha: OLD }, { changes_by: '["other"]' }, { my_review_at: minutesAgo(1) },
    ]) {
      assert.equal(plan({ ...blocked, ...over }).action, undefined);
    }
    assert.equal(plan(blocked, { ...on, dryRun: true }).action, undefined);
    const now = Date.now();
    for (const context of [{ paused: true }, { reviewing: true }, { queue: [{ number: 2, expires_at: new Date(now + 3600_000).toISOString() }] }]) {
      assert.equal(mergePlan(record(blocked), on, 'me', now, context).action, undefined);
    }
  });

  it('can merge with failing optional checks once the wait is over', () => {
    const settings = { ...on, merge: { ...on.merge, ignoreFailingChecks: true } };
    const unstable = { mergeable_state: 'unstable' };
    const waiting = plan({ ...unstable, my_review_at: minutesAgo(3) }, settings);
    assert.equal(waiting.go, false);
    assert.equal(waiting.note, 'Merges after the wait');
    assert.ok(waiting.at);
    assert.deepEqual(plan(unstable, settings), { status: 'waiting', note: 'Merging', at: null, go: true });
    assert.deepEqual(plan({ mergeable_state: 'blocked' }, settings), { status: 'waiting', note: 'Waiting for required checks or reviews', at: null, go: false });
    assert.equal(plan({ ...unstable, merge_failed_sha: HEAD, merge_failed_at: minutesAgo(5) }, settings).status, 'failed');
  });

  it("doesn't retry a failed merge of the same commit for a while", () => {
    const failed = plan({ merge_failed_sha: HEAD, merge_failed_at: minutesAgo(5), merge_note: 'Merge failed: Merge method not allowed' });
    assert.equal(failed.status, 'failed');
    assert.equal(failed.go, false);
    assert.equal(plan({ merge_failed_sha: HEAD, merge_failed_at: minutesAgo(31) }).go, true);
    assert.equal(plan({ merge_failed_sha: OLD, merge_failed_at: minutesAgo(1) }).go, true, 'new commits are tried straight away');
  });

  it('describes merged and closed PRs', () => {
    assert.equal(plan({ state: 'merged', merged_by: 'lead' }).note, 'Merged by @lead');
    assert.equal(plan({ state: 'merged', merged_by: 'me', merge_note: 'Merged by auto-merge (squash)' }).note, 'Merged by auto-merge (squash)');
    assert.equal(plan({ state: 'closed' }).note, 'Closed without merging');
  });
});

type Review = { user: { login: string }; state: string; commit_id: string; submitted_at: string };
const thread = (id: string, startedBy: string | null, isResolved = false) => ({
  id, isResolved, comments: { nodes: [{ author: startedBy === null ? null : { login: startedBy } }] },
});
type FakeGitHubOptions = {
  pages?: ReturnType<typeof thread>[][];
  onListThreads?: () => void;
  resolveError?: (id: string) => Error | undefined;
  defaultBranch?: string;
  protectedBranch?: boolean;
  openPrs?: { number: number }[];
  listError?: Error;
};

// GitHub for one PR: its details, its reviews and threads, and what was merged or deleted.
function fakeGitHub(pr: Record<string, unknown> = {}, reviews: Review[] = [], mergeFails?: { status: number; message: string }, options: FakeGitHubOptions = {}) {
  const { pages = [[]], onListThreads, resolveError, defaultBranch = 'main', protectedBranch = false, openPrs = [], listError } = options;
  const calls = { get: 0, reviews: 0, merged: [] as unknown[], deleted: [] as string[], branchChecks: [] as unknown[], threadPages: [] as (string | null)[], resolved: [] as string[] };
  const data = () => ({
    title: 'Fix', html_url: 'https://github.com/acme/api/pull/1', user: { login: 'author' }, draft: false, state: 'open', merged: false,
    head: { sha: HEAD, ref: 'fix', repo: { full_name: 'acme/api' } }, base: { sha: 'b'.repeat(40), ref: 'main', repo: { full_name: 'acme/api' } },
    additions: 1, deletions: 0, changed_files: 1,
    mergeable_state: 'clean', updated_at: 't1', merged_at: null, merged_by: null, ...pr,
  });
  const gh = {
    me: 'me',
    octokit: {
      graphql: async (query: string, variables: { id: string; cursor: string | null }) => {
        if (query.includes('resolveReviewThread')) {
          const { id } = variables;
          calls.resolved.push(id);
          const error = resolveError?.(id);
          if (error) throw error;
          return { resolveReviewThread: { thread: { id, isResolved: true } } };
        }
        assert.match(query, /reviewThreads\(first: 100, after: \$cursor\)/);
        assert.match(query, /comments\(first: 1\)/);
        const page = Number(variables.cursor ?? 0);
        calls.threadPages.push(variables.cursor);
        onListThreads?.();
        const hasNextPage = page + 1 < pages.length;
        return { repository: { pullRequest: { reviewThreads: { nodes: pages[page], pageInfo: { hasNextPage, endCursor: hasNextPage ? String(page + 1) : null } } } } };
      },
      paginate: async (fn: (p: unknown) => Promise<{ data: unknown[] }>, params: unknown) => (await fn(params)).data,
      rest: {
        pulls: {
          get: async () => (calls.get++, { data: data() }),
          listReviews: async () => (calls.reviews++, { data: reviews }),
          list: async (args: unknown) => {
            calls.branchChecks.push({ method: 'pulls.list', args });
            if (listError) throw listError;
            return { data: openPrs };
          },
          merge: async (args: unknown) => {
            if (mergeFails) throw Object.assign(new Error(mergeFails.message), { status: mergeFails.status, response: { data: { message: mergeFails.message } } });
            calls.merged.push(args);
            Object.assign(pr, { state: 'closed', merged: true });
            return { data: { merged: true } };
          },
        },
        repos: {
          createCommitStatus: async () => { throw Object.assign(new Error('Forbidden'), { status: 403 }); },
          get: async (args: unknown) => {
            calls.branchChecks.push({ method: 'repos.get', args });
            return { data: { default_branch: defaultBranch } };
          },
          getBranch: async (args: unknown) => {
            calls.branchChecks.push({ method: 'repos.getBranch', args });
            return { data: { protected: protectedBranch } };
          },
        },
        git: { deleteRef: async (a: { ref: string }) => void calls.deleted.push(a.ref) },
      },
    },
  } as unknown as GitHub;
  return { gh, calls };
}

const review = (login: string, state: string, commit = HEAD, minutes = 30): Review => ({ user: { login }, state, commit_id: commit, submitted_at: minutesAgo(minutes) });

describe('reading a PR from GitHub', () => {
  it('keeps the latest approval or change request, as GitHub does', async () => {
    const { gh } = fakeGitHub({}, [
      review('me', 'CHANGES_REQUESTED', OLD, 60),
      review('me', 'APPROVED', HEAD, 20),
      review('me', 'COMMENTED', HEAD, 10),
      review('lead', 'CHANGES_REQUESTED', HEAD, 15),
      review('other', 'APPROVED', HEAD, 15),
      review('other', 'DISMISSED', HEAD, 5),
    ]);
    const pr = await fetchPr(gh, 'acme/api', 1);
    assert.equal(pr.my_review, 'APPROVED', 'a later comment does not undo an approval');
    assert.equal(pr.my_review_sha, HEAD);
    assert.deepEqual(JSON.parse(pr.changes_by), ['lead']);
    assert.deepEqual(JSON.parse(pr.approved_by), [], 'a dismissed approval no longer counts');
  });

  it('tells a comment, a dismissal and an unsubmitted draft apart', async () => {
    assert.equal((await fetchPr(fakeGitHub({}, [review('me', 'COMMENTED')]).gh, 'acme/api', 1)).my_review, 'COMMENTED');
    assert.equal((await fetchPr(fakeGitHub({}, [review('me', 'APPROVED'), review('me', 'DISMISSED')]).gh, 'acme/api', 1)).my_review, null);
    const pending = await fetchPr(fakeGitHub({}, [review('me', 'PENDING')]).gh, 'acme/api', 1);
    assert.equal(pending.my_pending, 1);
    assert.equal(pending.my_review, null);
    assert.equal((await fetchPr(fakeGitHub({ state: 'closed', merged: true, merged_by: { login: 'lead' } }).gh, 'acme/api', 1)).state, 'merged');
  });
});

describe('keeping reviewed PRs up to date, and merging them', () => {
  let dir: string;
  let db: Db;
  let cfg: SettingsStore;
  let jobId: number;
  const open = (over: Partial<OpenPr> = {}) =>
    new Map([['acme/api', [{ repo: 'acme/api', number: 1, title: 'Fix', url: 'u', author: 'author', draft: false, headSha: HEAD, baseRef: 'main', requestedReviewers: [], updatedAt: 't1', ...over }]]]);

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'prr-prs-'));
    db = new Db(dir);
    cfg = new SettingsStore(db);
    setRepo(cfg, 'acme/api', { dryRun: false, mode: 'publish', merge: { enabled: true, method: 'rebase', delayMin: 0, deleteBranch: true, excludeBranches: [] } });
    const job = db.insertJob({
      repo: 'acme/api', pr_number: 1, pr_title: 'Fix', pr_url: 'u', author: 'author', head_sha: HEAD, base_sha: 'b'.repeat(40),
      since_sha: null, mode: 'publish', source: 'request', dry_run: 0, state: 'queued', additions: 1, deletions: 0, changed_files: 1,
    });
    jobId = job.id;
    db.setState(jobId, 'done', { review_id: 9, review_state: 'APPROVED' });
  });

  afterEach(() => {
    db.sql.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('defaults the branch keep list to main, master and dev', () => {
    assert.deepEqual(cfg.forRepo('acme/api').merge.keepBranches, ['main', 'master', 'dev']);
  });

  describe('resolving conversations before merging', () => {
    const repo = 'acme/api';

    beforeEach(() => {
      setRepo(cfg, repo, { approval: { resolveThreads: false } });
    });

    it('resolves every open conversation across pages and waits for a later refresh to merge', async (t) => {
      const now = Date.now();
      t.mock.timers.enable({ apis: ['Date'], now });
      const details = { mergeable_state: 'blocked' };
      const { gh, calls } = fakeGitHub(details, [review('me', 'APPROVED')], undefined, {
        pages: [[thread('other', 'lead'), thread('closed', 'other', true)], [thread('owner', 'me'), thread('unknown', null)]],
      });
      const tracker = new PrTracker(gh, cfg, db);

      await tracker.refresh(open());
      assert.deepEqual(calls.threadPages, [null, '1', null, '1', null, '1']);
      assert.deepEqual(calls.resolved, ['other', 'owner', 'unknown']);
      assert.deepEqual(calls.merged, []);
      assert.equal(tracker.record(repo, 1)?.unresolved_threads, 3);
      assert.equal(tracker.record(repo, 1)?.threads_cleared_sha, HEAD);
      assert.ok(db.events(jobId).some((e) => e.message === 'Resolved 3 open conversations so it can merge'));

      details.mergeable_state = 'clean';
      t.mock.timers.setTime(now + 60_000);
      await tracker.refresh(open());
      assert.equal(calls.merged.length, 1);
      assert.equal(tracker.record(repo, 1)?.unresolved_threads, null);
    });

    it('warns on a partial failure and records the attempted head', async () => {
      const { gh, calls } = fakeGitHub({ mergeable_state: 'blocked' }, [review('me', 'APPROVED')], undefined, {
        pages: [[thread('fail', 'lead'), thread('ok', 'other')]],
        resolveError: (id) => id === 'fail' ? new Error('Permission denied') : undefined,
      });
      const tracker = new PrTracker(gh, cfg, db);
      await tracker.refresh(open());
      assert.equal(tracker.record(repo, 1)?.threads_cleared_sha, HEAD);
      assert.ok(db.events(jobId).some((e) => e.level === 'warn' && e.message === "Couldn't resolve conversations: Permission denied"));
      assert.ok(db.events(jobId).some((e) => e.message === 'Resolved 1 open conversation so it can merge'));
      await tracker.refresh(open());
      assert.deepEqual(calls.resolved, ['fail', 'ok']);
      assert.deepEqual(calls.merged, []);
    });

    it('propagates rate limits and keeps the head eligible to retry', async () => {
      const error = Object.assign(new Error('GraphQL Rate Limit Exceeded'), { response: { data: { errors: [{ type: 'RATE_LIMITED' }] } } });
      const { gh, calls } = fakeGitHub({ mergeable_state: 'blocked' }, [review('me', 'APPROVED')], undefined, {
        pages: [[thread('other', 'lead')]], resolveError: () => error,
      });
      const tracker = new PrTracker(gh, cfg, db);
      await assert.rejects(tracker.refresh(open()), { status: 429, cause: error });
      assert.equal(tracker.record(repo, 1)?.threads_cleared_sha, null);
      assert.deepEqual(calls.merged, []);
    });

    it('checks for a pause after listing the conversations and resumes on a later refresh', async () => {
      const pause = new MergePause(db);
      let reads = 0;
      const { gh, calls } = fakeGitHub({ mergeable_state: 'blocked' }, [review('me', 'APPROVED')], undefined, {
        pages: [[thread('other', 'lead')]], onListThreads: () => { if (++reads === 3) pause.set(true, '@owner'); },
      });
      const tracker = new PrTracker(gh, cfg, db);
      await tracker.refresh(open());
      assert.deepEqual(calls.resolved, []);
      assert.equal(tracker.record(repo, 1)?.threads_cleared_sha, null);
      pause.set(false, '@owner');
      await tracker.refresh(open());
      assert.deepEqual(calls.resolved, ['other']);
    });
  });

  it('skips the merge if paused during the fresh read and allows it after continuing', async (t) => {
    const { gh, calls } = fakeGitHub({}, [review('me', 'APPROVED')]);
    const pause = new MergePause(db);
    const get = gh.octokit.rest.pulls.get;
    t.mock.method(gh.octokit.rest.pulls, 'get', async (...args: Parameters<typeof get>) => {
      const response = await get(...args);
      if (calls.get === 2) pause.set(true, '@owner');
      return response;
    });
    const tracker = new PrTracker(gh, cfg, db);
    await tracker.refresh(open());
    assert.equal(calls.get, 2);
    assert.deepEqual(calls.merged, []);
    assert.deepEqual(tracker.rows()[0].merge, { status: 'held', note: 'Auto-merge is paused', at: null });
    pause.set(false, '@owner');
    await tracker.refresh(open());
    assert.equal(calls.merged.length, 1);
  });

  it('holds a reviewed PR when GitHub refuses merge-order status writes', async () => {
    const { gh, calls } = fakeGitHub({}, [review('me', 'APPROVED')]);
    const mergeFirst = new MergeFirst(gh, cfg, db);
    const first = await mergeFirst.request({ repo: 'acme/api', number: 2, by: 'alice@example.com' });
    const tracker = new PrTracker(gh, cfg, db, mergeFirst);
    await tracker.refresh(open());
    assert.ok(mergeFirst.statusError);
    assert.deepEqual(calls.merged, []);
    assert.deepEqual(tracker.rows()[0].merge, {
      status: 'waiting', note: 'Waiting for #2 to merge first into main', at: first.expires_at,
    });
    await mergeFirst.cancel({ repo: 'acme/api', number: 2, by: 'alice@example.com', admin: false });
    await tracker.refresh(open());
    assert.equal(calls.merged.length, 1);
  });

  it('merges the approved commit with the repo\'s method, then deletes the branch', async () => {
    const approval = review('me', 'APPROVED');
    const { gh, calls } = fakeGitHub({}, [approval]);
    const tracker = new PrTracker(gh, cfg, db);
    await tracker.refresh(open());
    assert.deepEqual(calls.merged, [{ owner: 'acme', repo: 'api', pull_number: 1, sha: HEAD, merge_method: 'rebase' }], 'only the approved commit can be merged');
    const repo = { owner: 'acme', repo: 'api' };
    assert.deepEqual(calls.branchChecks, [
      { method: 'repos.get', args: repo },
      { method: 'repos.getBranch', args: { ...repo, branch: 'fix' } },
      { method: 'pulls.list', args: { ...repo, base: 'fix', state: 'open', per_page: 1 } },
    ]);
    assert.deepEqual(calls.deleted, ['heads/fix']);
    const [row] = tracker.rows();
    assert.equal(row.state, 'merged');
    assert.equal(row.merge.note, 'Merged by auto-merge (rebase)');
    assert.equal(row.review, 'approved');
    assert.equal(row.approvedAt, approval.submitted_at);
    assert.ok(db.events(jobId).some((e) => e.message === 'Merged by auto-merge (rebase) into main'));
  });

  const keptBranches: { branch: string; reason: string; checks: number; keepBranches?: string[]; options?: FakeGitHubOptions }[] = [
    { branch: 'dev', reason: "it's on the keep list", checks: 0 },
    { branch: 'unit/team', reason: "it's on the keep list", checks: 0, keepBranches: ['unit/*'] },
    { branch: 'trunk', reason: "it's the default branch", checks: 1, options: { defaultBranch: 'trunk' } },
    { branch: 'release/v1', reason: "it's a protected branch", checks: 2, options: { protectedBranch: true } },
    { branch: 'unit/team', reason: 'other open PRs merge into it', checks: 3, options: { openPrs: [{ number: 2 }] } },
    { branch: 'feature/x', reason: "couldn't check whether it's safe to delete", checks: 3, options: { listError: new Error('Permission denied') } },
  ];
  for (const { branch, reason, checks, keepBranches, options } of keptBranches) {
    it(`keeps ${branch} after merging when ${reason}`, async () => {
      if (keepBranches) {
        const { merge } = cfg.forRepo('acme/api');
        setRepo(cfg, 'acme/api', { merge: { ...merge, keepBranches } });
      }
      const head = { sha: HEAD, ref: branch, repo: { full_name: 'acme/api' } };
      const { gh, calls } = fakeGitHub({ head }, [review('me', 'APPROVED')], undefined, options);
      await new PrTracker(gh, cfg, db).refresh(open());
      assert.equal(calls.merged.length, 1);
      assert.equal(calls.branchChecks.length, checks);
      assert.deepEqual(calls.deleted, []);
      assert.ok(db.events(jobId).some((e) => e.message === `Kept the branch ${branch}: ${reason}`));
    });
  }

  it('keeps the branch and propagates a rate limit during a safety check', async () => {
    const error = Object.assign(new Error('Too many requests'), { status: 429 });
    const { gh, calls } = fakeGitHub({}, [review('me', 'APPROVED')], undefined, { listError: error });
    const tracker = new PrTracker(gh, cfg, db);
    await assert.rejects(tracker.refresh(open()), (err) => err === error);
    assert.equal(tracker.rows()[0].state, 'merged');
    assert.deepEqual(calls.deleted, []);
  });

  it('rechecks and merges an unstable PR when the repo allows it', async () => {
    const { gh, calls } = fakeGitHub({ mergeable_state: 'unstable' }, [review('me', 'APPROVED')]);
    const tracker = new PrTracker(gh, cfg, db);
    const { merge } = cfg.forRepo('acme/api');
    assert.equal(merge.ignoreFailingChecks, false);
    await tracker.refresh(open());
    assert.equal(calls.merged.length, 0);

    setRepo(cfg, 'acme/api', { merge: { ...merge, ignoreFailingChecks: true } });
    await tracker.refresh(open());
    assert.equal(calls.get, 2, 'the PR was read fresh before merging');
    assert.equal(calls.merged.length, 1);
    assert.equal(tracker.rows()[0].merge.note, 'Merged by auto-merge (rebase, checks failing)');
  });

  it('merges nothing while the repo is a dry run, or the PR is held', async () => {
    const { gh, calls } = fakeGitHub({}, [review('me', 'APPROVED')]);
    const tracker = new PrTracker(gh, cfg, db);
    setRepo(cfg, 'acme/api', { dryRun: true });
    await tracker.refresh(open());
    assert.equal(calls.merged.length, 0);
    assert.equal(tracker.rows()[0].merge.note, 'Not during a dry run');

    setRepo(cfg, 'acme/api', { dryRun: false });
    assert.equal(tracker.setHold('acme/api', 1, true), true);
    await tracker.refresh(open({ updatedAt: 't2' }));
    assert.equal(calls.merged.length, 0);
    assert.equal(tracker.rows()[0].merge.status, 'held');

    tracker.setHold('acme/api', 1, false);
    await tracker.refresh(open());
    assert.equal(calls.merged.length, 1, 'resuming lets it merge');
  });

  it('records a refused merge and waits before trying again', async () => {
    const { gh, calls } = fakeGitHub({}, [review('me', 'APPROVED')], { status: 405, message: 'Merge method not allowed.' });
    const tracker = new PrTracker(gh, cfg, db);
    await tracker.refresh(open());
    const [row] = tracker.rows();
    assert.equal(row.merge.status, 'failed');
    assert.equal(row.merge.note, 'Merge failed: Merge method not allowed');
    const gets = calls.get;
    await tracker.refresh(open());
    assert.equal(calls.get, gets, 'no second attempt, and no GitHub requests for an unchanged PR');
    assert.ok(db.events(jobId).some((e) => e.level === 'warn' && e.message.startsWith('Auto-merge failed')));
  });

  it('looks at a PR again only when it changed or left the open list', async () => {
    setRepo(cfg, 'acme/api', { merge: { enabled: false } });
    const { gh, calls } = fakeGitHub({}, [review('me', 'COMMENTED')]);
    const tracker = new PrTracker(gh, cfg, db);
    await tracker.refresh(open());
    assert.equal(calls.get, 1);
    const [row] = tracker.rows();
    assert.equal(row.review, 'commented', 'what GitHub shows now, over what was posted');
    assert.equal(row.approvedAt, null);
    await tracker.refresh(open());
    assert.equal(calls.get, 1, 'unchanged: no request');
    await tracker.refresh(open({ updatedAt: 't2' }));
    assert.equal(calls.get, 2);
    await tracker.refresh(new Map([['acme/api', []]]));
    assert.equal(calls.get, 3, 'gone from the open list: merged or closed');
    await tracker.refresh(new Map());
    assert.equal(calls.get, 3, 'a repo that was not checked says nothing');
  });

  it('looks up PRs in a repo that is no longer watched, once an hour', async () => {
    setRepo(cfg, 'acme/api', { enabled: false });
    const { gh, calls } = fakeGitHub({}, [review('me', 'COMMENTED')]);
    const tracker = new PrTracker(gh, cfg, db);
    await tracker.refresh(new Map());
    assert.equal(calls.get, 1);
    assert.equal(tracker.rows()[0].state, 'open');
    await tracker.refresh(new Map());
    assert.equal(calls.get, 1, 'not again within the hour');
    db.run(`UPDATE pull_requests SET checked_at = ?`, minutesAgo(61));
    await tracker.refresh(new Map());
    assert.equal(calls.get, 2);
  });

  it('announces new or changed PR rows but stays quiet after an unchanged recheck', async (t) => {
    const reviews = [review('me', 'APPROVED')];
    const { gh, calls } = fakeGitHub({ mergeable_state: 'blocked' }, reviews);
    const tracker = new PrTracker(gh, cfg, db);
    let announcements = 0;
    const onMessage = (message: StreamMessage) => {
      if (message.type === 'prs') announcements++;
    };
    bus.on('message', onMessage);
    t.after(() => { bus.off('message', onMessage); });

    await tracker.refresh(open());
    assert.equal(announcements, 1, 'the first stored row is a change');

    const stale = minutesAgo(2);
    db.run('UPDATE pull_requests SET checked_at = ?', stale);
    await tracker.refresh(open());
    assert.equal(calls.get, 2, 'the waiting PR was re-read');
    assert.ok(tracker.rows()[0].checkedAt! > stale, 'the check time was saved');
    assert.equal(announcements, 1, 'only the check time changed');

    reviews.push(review('me', 'CHANGES_REQUESTED'));
    db.run('UPDATE pull_requests SET checked_at = ?', stale);
    await tracker.refresh(open());
    assert.equal(calls.get, 3);
    assert.equal(tracker.rows()[0].review, 'changes_requested');
    assert.equal(announcements, 2, 'the review changed');
  });

  it("doesn't retry a PR it can't read on every check", async () => {
    setRepo(cfg, 'acme/api', { enabled: false });
    const { gh } = fakeGitHub();
    let tries = 0;
    (gh.octokit.rest.pulls as unknown as { get: () => never }).get = () => {
      tries++;
      throw Object.assign(new Error('Not Found'), { status: 404 });
    };
    const tracker = new PrTracker(gh, cfg, db);
    await tracker.refresh(new Map());
    await tracker.refresh(new Map());
    assert.equal(tries, 1);
    assert.equal(tracker.rows()[0].state, 'unknown');
  });

  it('shows what was posted until the PR is checked on GitHub', () => {
    const { gh } = fakeGitHub();
    const [row] = new PrTracker(gh, cfg, db).rows();
    assert.equal(row.state, 'unknown');
    assert.equal(row.review, 'approved');
    assert.equal(row.job.id, jobId);
  });

  it('shows the newest active job alongside the finished review', () => {
    const tracker = new PrTracker(fakeGitHub().gh, cfg, db);
    assert.equal(tracker.rows()[0].activeJobId, null);
    db.insertJob({ ...db.job(jobId)!, head_sha: OLD, state: 'waiting' });
    const queued = db.insertJob({ ...db.job(jobId)!, head_sha: 'd'.repeat(40), state: 'queued' });
    const [row] = tracker.rows();
    assert.equal(row.job.id, jobId);
    assert.equal(row.activeJobId, queued.id);
  });

  describe('resolving review threads after approval', () => {
    let repo: string;

    beforeEach(() => {
      repo = db.job(jobId)!.repo;
      setRepo(cfg, repo, { merge: { enabled: false } });
    });

    it('resolves only your unresolved threads across all pages, once per approved commit', async (t) => {
      setRepo(cfg, repo, { approval: { enabled: false, resolveThreads: false } });
      const details = { updated_at: 't1' };
      const { gh, calls } = fakeGitHub(details, [review('me', 'APPROVED')], undefined, { pages: [
        [thread('mine', 'me'), thread('other', 'other'), thread('resolved', 'me', true)],
        [thread('mixed-case', 'ME'), thread('deleted-author', null)],
      ] });
      const tracker = new PrTracker(gh, cfg, db);
      await tracker.refresh(open());
      assert.equal(tracker.record(repo, 1)?.threads_resolved_sha, null);
      setRepo(cfg, repo, { approval: { enabled: false } });

      let announcements = 0;
      const onMessage = (message: StreamMessage) => {
        if (message.type === 'prs') announcements++;
      };
      bus.on('message', onMessage);
      t.after(() => { bus.off('message', onMessage); });

      await tracker.refresh(open());
      assert.deepEqual(calls.threadPages, [null, '1']);
      assert.deepEqual(calls.resolved, ['mine', 'mixed-case']);
      assert.equal(tracker.record(repo, 1)?.threads_resolved_sha, HEAD);
      assert.ok(db.events(jobId).some((e) => e.message === 'Resolved 2 of your comment threads after the approval'));
      assert.equal(announcements, 1);

      await tracker.refresh(open());
      assert.equal(announcements, 1);
      details.updated_at = 't2';
      await tracker.refresh(open({ updatedAt: 't2' }));
      assert.deepEqual(calls.threadPages, [null, '1']);
      assert.deepEqual(calls.resolved, ['mine', 'mixed-case']);
      assert.equal(tracker.record(repo, 1)?.threads_resolved_sha, HEAD);
    });

    for (const [condition, approval, settings] of [
      ['the approval is on an older commit', review('me', 'APPROVED', OLD), {}],
      ['your review is a comment', review('me', 'COMMENTED'), {}],
      ['the repo is a dry run', review('me', 'APPROVED'), { dryRun: true }],
      ['the repo is switched off', review('me', 'APPROVED'), { enabled: false }],
      ['thread resolution is switched off', review('me', 'APPROVED'), { approval: { resolveThreads: false } }],
    ] as const) {
      it(`skips thread resolution when ${condition}`, async () => {
        setRepo(cfg, repo, settings);
        const { gh, calls } = fakeGitHub({}, [approval], undefined, { pages: [[thread('mine', 'me')]] });
        const tracker = new PrTracker(gh, cfg, db);
        await tracker.refresh(open());
        assert.deepEqual(calls.threadPages, []);
        assert.deepEqual(calls.resolved, []);
        assert.equal(tracker.record(repo, 1)?.threads_resolved_sha, null);
      });
    }

    it('skips a cached approval while the latest PR details are unavailable', async () => {
      setRepo(cfg, repo, { approval: { resolveThreads: false } });
      const { gh, calls } = fakeGitHub({}, [review('me', 'APPROVED')]);
      const tracker = new PrTracker(gh, cfg, db);
      await tracker.refresh(open());
      setRepo(cfg, repo, { approval: { resolveThreads: true } });
      await tracker.refresh(open({ headSha: OLD, updatedAt: 't2' }));
      assert.deepEqual(calls.threadPages, []);
      assert.equal(tracker.record(repo, 1)?.threads_resolved_sha, null);
    });

    it('attempts at most five PRs per cycle and stays quiet when no threads resolve', async (t) => {
      setRepo(cfg, repo, { approval: { resolveThreads: false } });
      const { gh, calls } = fakeGitHub({}, [review('me', 'APPROVED')]);
      const tracker = new PrTracker(gh, cfg, db);
      const openPrs = open();
      await tracker.refresh(openPrs);
      const prs = openPrs.get(repo)!;
      for (let number = 2; number <= 6; number++) {
        db.run(`INSERT INTO pull_requests (repo, number, state, head_sha, my_review, my_review_sha, checked_at, gh_updated_at)
          SELECT repo, ?, state, head_sha, my_review, my_review_sha, checked_at, gh_updated_at FROM pull_requests WHERE repo = ? AND number = 1`, number, repo);
        prs.push({ ...prs[0], number });
      }
      setRepo(cfg, repo, { approval: { resolveThreads: true } });

      let announcements = 0;
      const onMessage = (message: StreamMessage) => {
        if (message.type === 'prs') announcements++;
      };
      bus.on('message', onMessage);
      t.after(() => { bus.off('message', onMessage); });

      await tracker.refresh(openPrs);
      assert.equal(calls.threadPages.length, 5);
      await tracker.refresh(openPrs);
      assert.equal(calls.threadPages.length, 6);
      assert.equal(announcements, 0);
    });

    it('warns when a mutation fails, continues resolving, and tries again only for a new commit', async () => {
      const head = { sha: HEAD, ref: 'fix', repo: { full_name: repo } };
      const details = { head, updated_at: 't1' };
      const reviews = [review('me', 'APPROVED')];
      const { gh, calls } = fakeGitHub(details, reviews, undefined, {
        pages: [[thread('failed', 'me'), thread('mine', 'me')]],
        resolveError: (id) => id === 'failed' && head.sha === HEAD ? new Error('Permission denied') : undefined,
      });
      const tracker = new PrTracker(gh, cfg, db);

      await tracker.refresh(open());
      assert.deepEqual(calls.resolved, ['failed', 'mine']);
      assert.equal(tracker.record(repo, 1)?.threads_resolved_sha, HEAD);
      assert.ok(db.events(jobId).some((e) => e.level === 'warn' && e.message.includes('Permission denied')));
      await tracker.refresh(open());
      assert.deepEqual(calls.threadPages, [null]);

      head.sha = OLD;
      details.updated_at = 't2';
      reviews.push(review('me', 'APPROVED', OLD));
      await tracker.refresh(open({ headSha: OLD, updatedAt: 't2' }));
      assert.deepEqual(calls.threadPages, [null, null]);
      assert.equal(tracker.record(repo, 1)?.threads_resolved_sha, OLD);
    });

    it('propagates a rate-limit error and leaves the commit eligible to retry', async () => {
      const error = Object.assign(new Error('Too many requests'), { status: 429 });
      const { gh } = fakeGitHub({}, [review('me', 'APPROVED')], undefined, {
        pages: [[thread('mine', 'me')]], resolveError: () => error,
      });
      const tracker = new PrTracker(gh, cfg, db);
      await assert.rejects(tracker.refresh(open()), (err) => err === error);
      assert.equal(tracker.record(repo, 1)?.threads_resolved_sha, null);
      assert.deepEqual(db.events(jobId).filter((e) => e.level === 'warn'), []);
    });

    it('propagates a GraphQL rate limit as an error the poller can classify', async () => {
      const error = Object.assign(new Error('GraphQL Rate Limit Exceeded'), { response: { data: { errors: [{ type: 'RATE_LIMITED' }] } } });
      const { gh } = fakeGitHub({}, [review('me', 'APPROVED')], undefined, {
        pages: [[thread('mine', 'me')]], resolveError: () => error,
      });
      const tracker = new PrTracker(gh, cfg, db);
      await assert.rejects(tracker.refresh(open()), { status: 429, cause: error });
      assert.equal(tracker.record(repo, 1)?.threads_resolved_sha, null);
    });
  });

  describe('re-reviewing an outdated approval from the dashboard', () => {
    let poller: Poller;
    let details: { state: string };

    beforeEach(async () => {
      details = { state: 'open' };
      const { gh } = fakeGitHub(details, [review('me', 'APPROVED', OLD)]);
      const tracker = new PrTracker(gh, cfg, db);
      setRepo(cfg, 'acme/api', { merge: { enabled: false } });
      db.updateJob(jobId, { head_sha: OLD });
      await tracker.refresh(open());
      poller = new Poller(gh, cfg, db, {} as never, {} as never, undefined, tracker);
    });

    it('queues a normal follow-up for the fresh head and records the original approval commit', async () => {
      db.run('UPDATE pull_requests SET head_sha = ?', OLD);
      const { status, job } = await poller.rereviewOutdated('acme/api', 1);
      assert.equal(status, 'queued');
      assert.equal(job?.kind, 'review');
      assert.equal(job?.state, 'queued');
      assert.equal(job?.source, 'manual');
      assert.equal(job?.head_sha, HEAD);
      assert.equal(job?.since_sha, OLD);
      assert.ok(db.events(job!.id).some((event) => event.message === `Re-review requested from the dashboard: your approval was on ${OLD.slice(0, 7)}`));
    });

    it('returns the active job even when it is for an older commit', async () => {
      const active = db.insertJob({ ...db.job(jobId)!, kind: 'recheck', state: 'waiting' });
      const result = await poller.rereviewOutdated('acme/api', 1);
      assert.equal(result.status, 'already_queued');
      assert.equal(result.job?.id, active.id);
      assert.equal(db.jobsForPr('acme/api', 1).length, 2);
    });

    it('points to a finished review already on the latest commit', async () => {
      const reviewed = db.insertJob({ ...db.job(jobId)!, head_sha: HEAD, state: 'done' });
      const result = await poller.rereviewOutdated('acme/api', 1);
      assert.equal(result.status, 'already_reviewed');
      assert.equal(result.job?.id, reviewed.id);
      assert.ok(result.message.includes(`#${reviewed.id}`));
    });

    it('returns not_outdated when the approval is on the latest commit', async () => {
      db.run('UPDATE pull_requests SET my_review_sha = ?', HEAD);
      assert.deepEqual(await poller.rereviewOutdated('acme/api', 1), {
        status: 'not_outdated', job: null, message: 'Your approval is on the latest commit',
      });
    });

    it('returns not_outdated when there is no standing approval', async () => {
      db.run("UPDATE pull_requests SET my_review = 'CHANGES_REQUESTED'");
      assert.equal((await poller.rereviewOutdated('acme/api', 1)).status, 'not_outdated');
    });

    it('refuses a closed PR', async () => {
      details.state = 'closed';
      await assert.rejects(poller.rereviewOutdated('acme/api', 1), /This PR is no longer open/);
    });

    it('refuses a disallowed repo', async () => {
      setRepo(cfg, 'acme/api', { enabled: false });
      await assert.rejects(poller.rereviewOutdated('acme/api', 1), /This repo is no longer in your repos list, or is switched off/);
    });

    it('reports a failed review already on the latest commit', async () => {
      const failed = db.insertJob({ ...db.job(jobId)!, head_sha: HEAD, state: 'failed' });
      await assert.rejects(poller.rereviewOutdated('acme/api', 1), new RegExp(`failed review.*job #${failed.id}`));
      assert.equal(db.job(failed.id)?.state, 'failed');
    });
  });
});
