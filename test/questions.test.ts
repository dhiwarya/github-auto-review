import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it, mock } from 'node:test';
import { bus } from '../src/bus.ts';
import { Db } from '../src/db.ts';
import type { GitHub } from '../src/github/client.ts';
import { RepoWatcher } from '../src/github/watch.ts';
import { Poller } from '../src/jobs/poller.ts';
import { mentions, QuestionWatcher } from '../src/jobs/questions.ts';
import { SettingsStore } from '../src/settings.ts';
import type { StreamMessage } from '../src/types.ts';
import { setRepo } from './helpers.ts';

describe('mentions', () => {
  it('recognizes the login regardless of case, including near punctuation or at the start of a line', () => {
    for (const text of ['@me', '@ME,', '(@me)', 'hello\n@me']) assert.equal(mentions(text, 'me'), true, text);
  });

  it('ignores email addresses, paths and longer logins', () => {
    for (const text of ['email@me.com', '/@me', '.@me', '-@me', '_@me', '@me-other', '@me_other', '@meee']) {
      assert.equal(mentions(text, 'me'), false, text);
    }
  });

  it('ignores fenced blocks, code spans and quoted lines', () => {
    for (const text of ['```ts\n@me\n```', '~~~~\n~~~\n@me\n~~~~', '```\n@me', 'Ask `@me`', '``a `\n@me``', '   > ask @me']) {
      assert.equal(mentions(text, 'me'), false, text);
    }
    assert.equal(mentions('> quoted @me\n~~~\n@me\n~~~\nAlso `@me`, but ask @ME here.', 'me'), true);
  });
});

const repo = 'acme/api';
const cursor = `questions_cursor:${repo}`;
const baseline = '2026-01-01T00:00:00.000Z';
const requestedAt = '2026-01-01T00:00:10Z';
const updatedAt = '2026-01-01T00:00:20Z';
const commentRoute = 'GET /repos/{owner}/{repo}/issues/comments';
const issueRoute = 'GET /repos/{owner}/{repo}/issues';
const pullRoute = 'GET /repos/{owner}/{repo}/pulls';
const issueUrl = '/acme/api/issues/4';
const comment = (id: number, extra: Record<string, unknown> = {}) => ({
  id, html_url: `${issueUrl}#issuecomment-${id}`, issue_url: `/repos${issueUrl}`,
  user: { login: 'author' }, body: 'Could you take a look, @me?', created_at: requestedAt, updated_at: updatedAt, ...extra,
});
const issue = (number: number, extra: Record<string, unknown> = {}) => ({
  id: 100 + number, number, title: 'How does this work?', html_url: `/acme/api/issues/${number}`,
  user: { login: 'author' }, body: '@me, can you help?', created_at: requestedAt, updated_at: updatedAt, ...extra,
});

function fakeGitHub() {
  const responses = { [commentRoute]: [] as unknown[], [issueRoute]: [] as unknown[], [pullRoute]: [] as unknown[] };
  const calls: { route: string; params: Record<string, unknown> }[] = [];
  const gh = {
    me: 'me', rateLimits: new Map(),
    octokit: {
      request: async (route: keyof typeof responses, params: Record<string, unknown> & { headers?: Record<string, string> }) => {
        calls.push({ route, params });
        const data = responses[route];
        assert.ok(data, `unexpected request to ${route}`);
        if (params.headers?.['if-none-match'] === '"v1"') throw Object.assign(new Error('Not modified'), { status: 304 });
        return { data, headers: { etag: '"v1"' } };
      },
    },
  } as unknown as GitHub;
  return { gh, responses, calls };
}

describe('QuestionWatcher', () => {
  let dir: string;
  let db: Db;
  let cfg: SettingsStore;
  let fake: ReturnType<typeof fakeGitHub>;
  let watcher: RepoWatcher;
  let questions: QuestionWatcher;
  const tick = () => mock.timers.tick(60_000);
  const check = () => questions.check([repo], watcher);

  beforeEach(() => {
    mock.timers.enable({ apis: ['Date'], now: new Date(baseline) });
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'prr-questions-'));
    db = new Db(dir);
    cfg = new SettingsStore(db);
    setRepo(cfg, repo, { answers: { enabled: true } });
    fake = fakeGitHub();
    watcher = new RepoWatcher(fake.gh, cfg, 0);
    questions = new QuestionWatcher(fake.gh, cfg, db);
  });

  afterEach(() => {
    mock.timers.reset();
    db.sql.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('starts at the current time without fetching or recording history', async () => {
    fake.responses[commentRoute] = [comment(1)];
    fake.responses[issueRoute] = [issue(4)];
    await questions.check([repo.toUpperCase()], watcher);
    assert.equal(db.getKv(cursor), baseline);
    assert.deepEqual(questions.rows(), []);
    assert.deepEqual(fake.calls, []);
  });

  it('records a new mentioning comment and ignores excluded authors, own comments, unrelated text and older creations', async () => {
    await check();
    tick();
    fake.responses[commentRoute] = [
      comment(1, { body: `@me ${'x'.repeat(4000)}` }),
      comment(2, { user: { login: 'ME' } }),
      comment(3, { user: { login: 'x[BOT]' } }),
      comment(4, { body: 'Ask @me <!-- ai-review ... -->' }),
      comment(5, { body: 'No mention here' }),
      comment(6, { created_at: '2025-12-31T23:59:59Z', updated_at: '2026-01-01T00:00:25Z' }),
      comment(7, { created_at: '2025-12-31T23:59:59Z' }),
    ];
    await check();
    const rows = questions.rows();
    assert.equal(rows.length, 1);
    const { body, ...row } = rows[0];
    assert.equal(body.length, 4000);
    assert.ok(body.startsWith('@me '));
    assert.deepEqual(row, {
      id: 1, repo, number: 4, is_pr: 0, source: 'comment', comment_id: 1, author: 'author',
      url: `${issueUrl}#issuecomment-1`, title: '',
      asked_at: requestedAt, detected_at: '2026-01-01T00:01:00.000Z', state: 'detected',
    });
    assert.equal(db.getKv(cursor), '2026-01-01T00:00:25Z', 'even an ignored edit moves the cursor');
    assert.deepEqual(fake.calls.map(({ route, params: { headers, ...params } }) => ({ route, params })), [
      { route: commentRoute, params: { owner: 'acme', repo: 'api', since: baseline, sort: 'updated', direction: 'asc', per_page: 100, page: 1 } },
      { route: issueRoute, params: { owner: 'acme', repo: 'api', since: baseline, state: 'all', sort: 'updated', direction: 'asc', per_page: 100, page: 1 } },
    ]);
  });

  it('records an issue body and a PR conversation comment but skips a PR body', async () => {
    await check();
    tick();
    fake.responses[issueRoute] = [issue(4, { created_at: '2026-01-01T00:00:15Z' }), issue(5, { pull_request: {} })];
    fake.responses[commentRoute] = [comment(1, { html_url: '/acme/api/pull/4#issuecomment-1' })];
    await check();
    assert.deepEqual(questions.rows().map(({ number, source, title, comment_id, is_pr }) => ({ number, source, title, comment_id, is_pr })), [
      { number: 4, source: 'issue', title: 'How does this work?', comment_id: null, is_pr: 0 },
      { number: 4, source: 'comment', title: '', comment_id: 1, is_pr: 1 },
    ]);
    assert.equal(questions.rows(1).length, 1);
  });

  it('deduplicates inclusive results and repeated inserts even if the cursor is rewound', async () => {
    const messages: StreamMessage[] = [];
    const receive = (msg: StreamMessage) => messages.push(msg);
    bus.on('message', receive);
    try {
      await check();
      tick();
      fake.responses[commentRoute] = [comment(1)];
      fake.responses[issueRoute] = [issue(4)];
      await check();
      tick();
      await check();
      assert.equal(fake.calls[2].params.since, updatedAt);

      db.setKv(cursor, baseline);
      tick();
      await questions.check([repo.toUpperCase()], watcher);
      assert.equal(questions.rows().length, 2);
      assert.deepEqual(messages, [{ type: 'questions' }]);
    } finally {
      bus.off('message', receive);
    }
  });

  it('forgets cached URLs for both routes after the cursor advances', async () => {
    await check();
    tick();
    fake.responses[commentRoute] = [comment(1)];
    await check();
    db.setKv(cursor, baseline);
    tick();
    await check();
    assert.deepEqual(fake.calls.slice(2).map(({ params }) => params.headers), [{}, {}]);
  });

  it('never requests a repo with question watching off', async () => {
    setRepo(cfg, repo, { answers: { enabled: false } });
    db.setKv(cursor, baseline);
    await check();
    tick();
    await check();
    assert.deepEqual(fake.calls, []);
  });

  it('waits at least 60 seconds between checks of the same repo', async () => {
    db.setKv(cursor, baseline);
    await check();
    mock.timers.tick(59_999);
    await questions.check([repo.toUpperCase()], watcher);
    assert.equal(fake.calls.length, 2);
    mock.timers.tick(1);
    await check();
    assert.equal(fake.calls.length, 4);
  });

  it('reuses the same since and ETags when nothing changes', async () => {
    await check();
    fake.responses[commentRoute] = [comment(1, { created_at: '2025-12-31T23:59:59Z', updated_at: '2026-01-01T00:00:00Z' })];
    tick();
    await check();
    tick();
    await check();
    assert.deepEqual(watcher.stats, { requests: 4, notModified: 2 });
    assert.deepEqual(fake.calls.slice(2).map(({ params }) => params.headers), [{ 'if-none-match': '"v1"' }, { 'if-none-match': '"v1"' }]);
    assert.ok(fake.calls.every(({ params }) => params.since === baseline));
    assert.equal(db.getKv(cursor), baseline);
    assert.deepEqual(questions.rows(), []);
  });

  it('lets the poller back off when GitHub rate-limits a question request', async () => {
    db.setKv(cursor, baseline);
    const limited = Object.assign(new Error('Slow down'), { status: 429 });
    const request = fake.gh.octokit.request;
    fake.gh.octokit.request = ((route: string, params: unknown) => {
      if (route === issueRoute) throw limited;
      return request(route, params as never);
    }) as typeof request;
    fake.responses[commentRoute] = [comment(1)];
    const poller = new Poller(fake.gh, cfg, db, {} as never, { syncOnce: async () => {} } as never, watcher, undefined, questions);
    await poller.pollOnce();
    assert.equal(poller.status().pauseReason, 'GitHub asked the app to slow down');
    assert.deepEqual(questions.rows(), []);
    assert.equal(db.getKv(cursor), baseline);
  });

  it('picks up a question in the poller without queuing work', async () => {
    const poller = new Poller(fake.gh, cfg, db, {} as never, { syncOnce: async () => {} } as never, watcher, undefined, questions);
    await poller.pollOnce();
    tick();
    fake.responses[commentRoute] = [comment(1)];
    await poller.pollOnce();
    assert.equal(questions.rows()[0].comment_id, 1);
    assert.deepEqual(fake.calls.map(({ route }) => route), [pullRoute, pullRoute, commentRoute, issueRoute]);
    assert.deepEqual(db.all('SELECT * FROM jobs'), []);
  });
});
