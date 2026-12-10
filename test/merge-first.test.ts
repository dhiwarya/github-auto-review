import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { Db } from '../src/db.ts';
import type { GitHub } from '../src/github/client.ts';
import type { OpenPr } from '../src/github/watch.ts';
import { mergeQueueHold, MergeFirst, MergeFirstError } from '../src/jobs/merge-first.ts';
import { Worker } from '../src/jobs/worker.ts';
import type { ReviewPipeline } from '../src/review/pipeline.ts';
import { SettingsStore } from '../src/settings.ts';
import type { Job } from '../src/types.ts';
import { setRepo } from './helpers.ts';

const repo = 'acme/api';
const alice = 'alice@example.com';
const bob = 'bob@example.com';
const hour = 3600_000;
const pr = (number: number, over: Partial<OpenPr> = {}): OpenPr => ({
  repo: 'Acme/API', number, title: `PR ${number}`, url: `https://github.com/${repo}/pull/${number}`,
  author: 'author', draft: false, headSha: number.toString(16).padStart(40, '0'), baseRef: 'dev',
  updatedAt: '2026-01-01T00:00:00.000Z', requestedReviewers: [], ...over,
});

type StatusWrite = NonNullable<Parameters<GitHub['octokit']['rest']['repos']['createCommitStatus']>[0]>;

function fixture(t: TestContext, initial = [pr(1), pr(2, { draft: true }), pr(3, { baseRef: 'main' })], viewerHost?: string) {
  const dir = fs.mkdtempSync('.merge-first-test-');
  const db = new Db(dir);
  t.after(() => {
    db.sql.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const cfg = new SettingsStore(db);
  setRepo(cfg, repo);
  const prs = new Map(initial.map((p) => [p.number, p]));
  const writes: StatusWrite[] = [];
  const fake = { fail: null as Error | null };
  const asGitHub = (p: OpenPr) => ({
    number: p.number, title: p.title, html_url: p.url, user: { login: p.author }, draft: p.draft, state: 'open',
    head: { sha: p.headSha }, base: { ref: p.baseRef, repo: { full_name: p.repo } },
  });
  const gh = {
    me: 'owner',
    octokit: {
      paginate: async (fn: (params: unknown) => Promise<{ data: unknown[] }>, params: unknown) => (await fn(params)).data,
      rest: {
        pulls: {
          get: async ({ pull_number }: { pull_number: number }) => {
            const p = prs.get(pull_number);
            if (!p) throw Object.assign(new Error('Missing PR'), { status: 404 });
            return { data: asGitHub(p) };
          },
          list: async ({ base }: { base: string }) => ({ data: [...prs.values()].filter((p) => p.baseRef === base).map(asGitHub) }),
        },
        repos: {
          createCommitStatus: async (status: StatusWrite) => {
            writes.push(status);
            if (fake.fail) throw fake.fail;
          },
        },
      },
    },
  } as unknown as GitHub;
  const service = new MergeFirst(gh, cfg, db, viewerHost);
  const open = () => new Map([[repo, [...prs.values()]]]);
  const request = (number: number, by = alice) => service.request({ repo, number, by });
  return { db, cfg, prs, writes, fake, service, open, request };
}

const isError = (statusCode: number, message: string) => (err: unknown) =>
  err instanceof MergeFirstError && err.statusCode === statusCode && err.message === message;

test('concurrent requests append in the same branch and a duplicate PR conflicts', async (t) => {
  const { service, request } = fixture(t);
  const added = await Promise.all([
    service.request({ repo: 'ACME/API', number: 1, by: alice }),
    request(2, bob),
  ]);
  assert.deepEqual(added.map((item) => item.position), [1, 2]);
  await assert.rejects(request(1, bob), isError(409, '#1 is already in the merge queue for dev'));
  assert.equal((await request(3)).base_ref, 'main');
  assert.deepEqual(service.active('Acme/API', 'dev').map((item) => item.number), [1, 2]);
  assert.deepEqual(service.active(repo, 'Dev'), []);
  assert.deepEqual(service.queues().map((q) => q.base_ref), ['dev', 'main']);
});

test('only the asker and owner can remove an item, and positions close up', async (t) => {
  const { db, request, service } = fixture(t);
  const first = await request(1);
  await request(2, bob);
  await assert.rejects(service.cancel({ repo, number: 1, by: bob, admin: false }), isError(403, `Only ${alice} or the dashboard owner can cancel this`));
  await service.cancel({ repo, number: 1, by: '@owner', admin: true });
  assert.equal(db.get<{ ended_reason: string }>('SELECT ended_reason FROM merge_first WHERE id = ?', first.id)?.ended_reason, 'cancelled by @owner');
  await assert.rejects(service.cancel({ repo, number: 1, by: alice, admin: false }), isError(404, 'No active merge-first request for that PR'));
  assert.deepEqual(service.active(repo, 'dev').map((item) => [item.number, item.position]), [[2, 1]]);
  await service.cancel({ repo, number: 2, by: bob, admin: false });
  assert.deepEqual(service.queues(), []);
});

test('only chosen branches accept additions and removed branches keep their existing queue', async (t) => {
  const base = 'release';
  const { cfg, service, open, request } = fixture(t, [pr(1, { baseRef: base }), pr(2, { baseRef: base })]);
  await assert.rejects(request(1), isError(400, 'Only PRs into main or dev can be queued'));

  assert.ok(cfg.update({ ...cfg.all, schedule: { ...cfg.schedule, mergeQueueBranches: ['main', base] } }).ok);
  const first = await request(1);
  assert.ok(cfg.update({ ...cfg.all, schedule: { ...cfg.schedule, mergeQueueBranches: ['main'] } }).ok);
  await service.refresh(open());
  assert.deepEqual(service.active(repo, base).map((item) => item.id), [first.id]);
  await assert.rejects(request(2), isError(400, 'Only PRs into main can be queued'));

  await service.cancel({ repo, base, number: 1, by: alice, admin: false });
  assert.deepEqual(service.queues(), []);
});

test('expires at the configured hour, releases review priority and promotes the next item', async (t) => {
  const now = Date.parse('2026-01-01T00:00:00.000Z');
  t.mock.timers.enable({ apis: ['Date'], now });
  const { db, cfg, service, writes, open, request } = fixture(t);
  const settings = cfg.all;
  settings.schedule.mergeFirstHours = 2;
  assert.ok(cfg.update(settings).ok);
  const job = queue(db, 1, 'waiting');
  const first = await request(1);
  assert.equal(Date.parse(first.expires_at), now + 2 * hour);
  assert.equal(db.get<{ first: number }>('SELECT first FROM jobs WHERE id = ?', job.id)?.first, 1);
  t.mock.timers.setTime(now + hour);
  await request(2);
  t.mock.timers.setTime(now + 2 * hour);
  assert.deepEqual(service.active(repo, 'dev').map((item) => item.number), [2]);
  await service.refresh(open());
  assert.equal(db.get<{ ended_reason: string }>('SELECT ended_reason FROM merge_first WHERE id = ?', first.id)?.ended_reason, 'expired');
  assert.equal(db.get<{ first: number }>('SELECT first FROM jobs WHERE id = ?', job.id)?.first, 0);
  assert.equal(service.active(repo, 'dev')[0].position, 1);
  assert.equal(writes.filter((w) => w.sha === pr(2).headSha).at(-1)?.description, 'First in line for dev');
});

test('promotes the next entry when a successful open-list check shows the head merged or closed', async (t) => {
  const { db, prs, request, service, open, writes } = fixture(t);
  const first = await request(1);
  await request(2);
  await service.refresh(new Map());
  assert.equal(service.active(repo, 'dev')[0]?.id, first.id);
  prs.delete(1);
  await service.refresh(open());
  assert.deepEqual(service.active(repo, 'dev').map((item) => [item.number, item.position]), [[2, 1]]);
  assert.equal(db.get<{ ended_reason: string }>('SELECT ended_reason FROM merge_first WHERE id = ?', first.id)?.ended_reason, 'merged or closed');
  assert.equal(writes.at(-1)?.description, 'First in line for dev');
});

test('reordering keeps expiry, records the editor, and refreshes changed status descriptions immediately', async (t) => {
  const { request, service, open, writes } = fixture(t, [pr(1), pr(2), pr(3), pr(4)]);
  const first = await request(1);
  const second = await request(2);
  await request(3);
  const previous = writes.length;
  await assert.rejects(service.reorder({ repo, base: 'dev', numbers: [3, 2, 2], by: bob }), isError(409, 'The merge queue changed. Reload and try again.'));
  assert.equal(writes.length, previous);
  await service.reorder({ repo, base: 'dev', numbers: [2, 3, 1], by: bob });
  const [queued] = service.queues();
  assert.equal(queued.order_changed_by, bob);
  assert.ok(queued.order_changed_at);
  assert.deepEqual(queued.items.map((p) => [p.number, p.position]), [[2, 1], [3, 2], [1, 3]]);
  assert.equal(queued.items[0].expires_at, second.expires_at);
  assert.equal(queued.items[2].expires_at, first.expires_at);
  assert.deepEqual(writes.slice(previous).map((w) => [w.sha, w.state, w.description]), [
    [pr(2).headSha, 'success', 'First in line for dev'],
    [pr(3).headSha, 'pending', '2nd in line for dev, after #2'],
    [pr(1).headSha, 'pending', '3rd in line for dev, after #2'],
    [pr(4).headSha, 'pending', 'Waiting for #2, #3, #1 to merge first into dev'],
  ]);
  await service.refresh(open());
  assert.equal(writes.length, previous + 4);
  await service.cancel({ repo, number: 2, by: alice, admin: false });
  assert.deepEqual(writes.slice(previous + 4).map((w) => [w.sha, w.state, w.description]), [
    [pr(3).headSha, 'success', 'First in line for dev'],
    [pr(1).headSha, 'pending', '2nd in line for dev, after #3'],
    [pr(2).headSha, 'pending', 'Waiting for #3, #1 to merge first into dev'],
    [pr(4).headSha, 'pending', 'Waiting for #3, #1 to merge first into dev'],
  ]);
});

test('limits the list of PRs ahead and uses the earliest expiry for a hold', () => {
  const expires = '2026-01-01T03:00:00.000Z';
  const queue = [812, 820, 822, 823, 825].map((number) => ({ number, expires_at: expires }));
  queue[3].expires_at = '2026-01-01T00:00:00.000Z';
  assert.deepEqual(mergeQueueHold(queue, 825, 'dev'), {
    note: 'Waiting for #812, #820, #822 and 1 more to merge first into dev (5th in line)',
    at: queue[3].expires_at,
  });
});

test('shortens wait lists in GitHub descriptions and uses the correct ordinal suffix', async (t) => {
  const base = `release/${'x'.repeat(83)}`;
  const numbers = Array.from({ length: 14 }, (_, i) => 800 + i);
  const { cfg, request, writes } = fixture(t, numbers.map((number) => pr(number, { baseRef: base })));
  assert.ok(cfg.update({ ...cfg.all, schedule: { ...cfg.schedule, mergeQueueBranches: [base] } }).ok);
  for (const number of numbers.slice(0, -1)) await request(number);
  const status = (number: number) => writes.filter((w) => w.sha === pr(number).headSha).at(-1)?.description ?? '';
  assert.match(status(810), /^11th in line/);
  assert.match(status(811), /^12th in line/);
  assert.match(status(812), /^13th in line/);
  assert.match(status(813), /and \d+ more to merge first into release\//);
  assert.ok(writes.every((w) => (w.description?.length ?? 0) <= 140));
});

test('writes statuses immediately including drafts, and clears only recorded pending SHAs', async (t) => {
  const { prs, request, service, open, writes } = fixture(t, undefined, 'reviewer.example.com');
  await request(1);
  const meta = { owner: 'acme', repo: 'api', context: 'merge-order', target_url: 'https://reviewer.example.com/#/merge' };
  assert.deepEqual(writes, [
    { ...meta, sha: pr(1).headSha, state: 'success', description: 'First in line for dev' },
    { ...meta, sha: pr(2).headSha, state: 'pending', description: 'Waiting for #1 to merge first into dev' },
  ]);
  await service.refresh(open());
  assert.equal(writes.length, 2);
  const next = 'b'.repeat(40);
  prs.set(2, pr(2, { draft: true, headSha: next }));
  await service.refresh(open());
  await service.refresh(open());
  assert.deepEqual(writes.slice(2), [{ ...meta, sha: next, state: 'pending', description: 'Waiting for #1 to merge first into dev' }]);
  prs.delete(2);
  await service.cancel({ repo, number: 1, by: alice, admin: false });
  assert.deepEqual(writes.slice(3), [
    { ...meta, sha: pr(2).headSha, state: 'success', description: 'No merge-order hold' },
    { ...meta, sha: next, state: 'success', description: 'No merge-order hold' },
  ]);
  await service.refresh(open());
  assert.equal(writes.length, 5);
});

test('emptying one branch clears only that branch while another queue remains active', async (t) => {
  const { request, service, writes } = fixture(t, [pr(1), pr(2), pr(3, { baseRef: 'main' }), pr(4, { baseRef: 'main' })]);
  await request(1);
  await request(3);
  const previous = writes.length;
  await service.cancel({ repo, number: 1, by: alice, admin: false });
  assert.deepEqual(writes.slice(previous).map((w) => [w.sha, w.description]), [[pr(2).headSha, 'No merge-order hold']]);
  assert.equal(service.active(repo, 'main')[0]?.number, 3);
});

test('caps a refresh at 20 GitHub writes including cleanup, then continues on later polls', async (t) => {
  const { request, service, open, writes } = fixture(t, Array.from({ length: 46 }, (_, i) => pr(i + 1)));
  await request(1);
  assert.equal(writes.length, 20);
  assert.ok(!('target_url' in writes[0]));
  await service.refresh(open());
  assert.equal(writes.length, 40);
  await service.refresh(open());
  assert.equal(writes.length, 46);
  await service.cancel({ repo, number: 1, by: alice, admin: false });
  assert.equal(writes.length, 66);
  await service.refresh(open());
  assert.equal(writes.length, 86);
  await service.refresh(open());
  assert.equal(writes.length, 91);
  assert.equal(new Set(writes.filter((w) => w.description === 'No merge-order hold').map((w) => w.sha)).size, 45);
});

test('keeps the marked PR successful when two PRs into the branch share a SHA', async (t) => {
  const sha = pr(1).headSha;
  const { request, service, prs, open, writes } = fixture(t, [pr(1), pr(2, { headSha: sha })]);
  await request(1);
  assert.deepEqual(writes.map((w) => [w.sha, w.state]), [[sha, 'success']]);
  prs.set(1, pr(1, { headSha: 'c'.repeat(40) }));
  await service.refresh(open());
  assert.deepEqual(writes.at(-1)?.state, 'pending');
  prs.set(1, pr(1));
  await service.refresh(open());
  assert.deepEqual([writes.at(-1)?.sha, writes.at(-1)?.state], [sha, 'success']);
});

test('reports a 403 and backs off status writes for 30 minutes without releasing the hold', async (t) => {
  const now = Date.parse('2026-01-01T00:00:00.000Z');
  t.mock.timers.enable({ apis: ['Date'], now });
  const { request, service, open, fake, writes } = fixture(t);
  fake.fail = Object.assign(new Error('Forbidden'), { status: 403 });
  await request(1);
  assert.equal(writes.length, 1);
  assert.equal(service.statusError, "The GitHub login can't set commit statuses here (a fine-grained token needs Commit statuses: Read and write)");
  assert.equal(service.active(repo, 'dev')[0]?.number, 1);
  fake.fail = null;
  t.mock.timers.setTime(now + hour / 2 - 1);
  await service.refresh(open());
  assert.equal(writes.length, 1);
  t.mock.timers.setTime(now + hour / 2);
  await service.refresh(open());
  assert.equal(writes.length, 3);
  assert.equal(service.statusError, null);
});

test('rethrows rate limits and retries unfinished cleanup', async (t) => {
  const { request, service, open, fake, writes } = fixture(t);
  await request(1);
  fake.fail = Object.assign(new Error('Slow down'), { status: 429 });
  await assert.rejects(service.cancel({ repo, number: 1, by: alice, admin: false }), fake.fail);
  assert.deepEqual(service.active(repo, 'dev'), []);
  assert.equal(service.statusError, null);
  fake.fail = null;
  await service.refresh(open());
  assert.deepEqual(writes.slice(-2).map((w) => [w.sha, w.description]), [
    [pr(2).headSha, 'No merge-order hold'], [pr(2).headSha, 'No merge-order hold'],
  ]);
});

function queue(db: Db, number: number, state: 'queued' | 'waiting' = 'queued') {
  const p = pr(number);
  return db.insertJob({
    repo: p.repo, pr_number: p.number, pr_title: p.title, pr_url: p.url, author: p.author, head_sha: p.headSha, base_sha: '',
    since_sha: null, mode: 'draft', source: 'request', dry_run: 0, state, additions: 1, deletions: 0, changed_files: 1,
  });
}

test('the worker uses the latest merge queue order ahead of older ordinary reviews', async (t) => {
  const { cfg, db, request, service } = fixture(t);
  const older = queue(db, 3);
  db.updateJob(older.id, { created_at: '2025-01-01T00:00:00.000Z' });
  const second = queue(db, 1);
  await request(1);
  await request(2);
  const urgent = queue(db, 2);
  await service.reorder({ repo, base: 'dev', numbers: [2, 1], by: bob });
  assert.deepEqual(db.all<{ pr_number: number; first: number }>('SELECT pr_number, first FROM jobs ORDER BY id').map((row) => ({ ...row })), [
    { pr_number: 3, first: 0 }, { pr_number: 1, first: 1 }, { pr_number: 2, first: 1 },
  ]);
  const started: number[] = [];
  const worker = new Worker(db, cfg, { run: async (job: Job) => { started.push(job.id); } } as unknown as ReviewPipeline);
  worker.start();
  await Promise.resolve();
  worker.stop();
  assert.deepEqual(started, [urgent.id]);
  assert.equal(db.job(older.id)?.state, 'queued');
  assert.equal(db.job(second.id)?.state, 'queued');
});

test('migrates the single-request tables and preserves pending statuses for later cleanup', async (t) => {
  const dir = fs.mkdtempSync('.merge-queue-migration-test-');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const legacy = new DatabaseSync(path.join(dir, 'reviewer.sqlite'));
  try {
    legacy.exec(`
      CREATE TABLE merge_first (
        id INTEGER PRIMARY KEY, repo TEXT NOT NULL, base_ref TEXT NOT NULL, number INTEGER NOT NULL,
        title TEXT, requested_by TEXT NOT NULL, requested_at TEXT NOT NULL, expires_at TEXT NOT NULL, ended_at TEXT, ended_reason TEXT
      );
      CREATE TABLE merge_order_statuses (
        repo TEXT NOT NULL, number INTEGER NOT NULL, head_sha TEXT NOT NULL, state TEXT NOT NULL,
        first_id INTEGER NOT NULL REFERENCES merge_first (id), updated_at TEXT NOT NULL, PRIMARY KEY (repo, number, head_sha)
      );
    `);
    legacy.prepare(`INSERT INTO merge_first VALUES (1, ?, 'dev', 1, 'PR 1', ?, ?, ?, NULL, NULL)`)
      .run(repo, alice, new Date().toISOString(), new Date(Date.now() + hour).toISOString());
    legacy.prepare(`INSERT INTO merge_order_statuses VALUES (?, 2, ?, 'pending', 1, ?)`).run(repo, pr(2).headSha, new Date().toISOString());
  } finally {
    legacy.close();
  }
  const db = new Db(dir);
  try {
    const writes: StatusWrite[] = [];
    const gh = { octokit: { rest: { repos: { createCommitStatus: async (status: StatusWrite) => writes.push(status) } } } } as unknown as GitHub;
    const service = new MergeFirst(gh, new SettingsStore(db), db);
    assert.equal(service.queues()[0].items[0].position, 1);
    const status = db.get<{ base_ref: string; state: string; description: string }>('SELECT base_ref, state, description FROM merge_order_statuses');
    assert.deepEqual({ ...status }, { base_ref: 'dev', state: 'pending', description: '' });
    await service.cancel({ repo, number: 1, by: alice, admin: false });
    assert.deepEqual(writes.map((w) => [w.sha, w.state, w.description]), [[pr(2).headSha, 'success', 'No merge-order hold']]);
  } finally {
    db.sql.close();
  }
});
