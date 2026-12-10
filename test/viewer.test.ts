import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { Db } from '../src/db.ts';
import { MergeFirst } from '../src/jobs/merge-first.ts';
import { createAccessVerifier } from '../src/server/access.ts';
import { createServer } from '../src/server/app.ts';
import { viewerConfig } from '../src/server/viewer-config.ts';
import { SettingsStore } from '../src/settings.ts';
import { setRepo } from './helpers.ts';

const teamDomain = 'myteam.cloudflareaccess.com';
const issuer = `https://${teamDomain}`;
const aud = 'example-audience';
const email = 'viewer@example.com';
const kid = 'example-key';
const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const otherKey = generateKeyPairSync('rsa', { modulusLength: 2048 });
const jwk = { ...publicKey.export({ format: 'jwk' }), kid, alg: 'RS256', use: 'sig' };

function jwt(claims: Record<string, unknown> = {}, header: Record<string, unknown> = {}, key = privateKey) {
  const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');
  const now = Math.floor(Date.now() / 1000);
  const input = `${encode({ alg: 'RS256', kid, ...header })}.${encode({ iss: issuer, aud: ['another-audience', aud], exp: now + 300, iat: now, email, ...claims })}`;
  return `${input}.${sign('RSA-SHA256', Buffer.from(input), key).toString('base64url')}`;
}

const fetchJwks: typeof fetch = async (url) => {
  assert.equal(url, `${issuer}/cdn-cgi/access/certs`);
  return Response.json({ keys: [jwk] });
};

test('Cloudflare Access verifies the signature and claims', async () => {
  const verify = createAccessVerifier(teamDomain, aud, fetchJwks);
  assert.equal(await verify(jwt()), email);
  assert.equal(await verify(jwt({ aud, nbf: Math.floor(Date.now() / 1000) + 30 })), email);

  const now = Math.floor(Date.now() / 1000);
  const invalid = {
    'wrong signature': jwt({}, {}, otherKey.privateKey),
    'wrong audience': jwt({ aud: ['wrong-audience'] }),
    'wrong issuer': jwt({ iss: 'https://example.com' }),
    'expired even within clock leeway': jwt({ exp: now - 1 }),
    'future nbf': jwt({ nbf: now + 90 }),
    'future iat': jwt({ iat: now + 90 }),
    'invalid nbf': jwt({ nbf: String(now) }),
    'missing expiration': jwt({ exp: undefined }),
    'missing email': jwt({ email: undefined }),
    'blank email': jwt({ email: ' ' }),
    'none algorithm': jwt({}, { alg: 'none' }).split('.').slice(0, 2).join('.') + '.',
    'HS256 algorithm': jwt({}, { alg: 'HS256' }),
    'malformed token': 'not-a-jwt',
    'malformed JSON': 'eA.eA.eA',
  };
  for (const [reason, token] of Object.entries(invalid)) assert.equal(await verify(token), undefined, reason);
});

test('Cloudflare Access caches JWKS and limits refreshes for unknown keys', async (t) => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  let requests = 0;
  let keys = [jwk];
  const verify = createAccessVerifier(teamDomain, aud, async () => {
    requests++;
    return Response.json({ keys });
  });
  const known = jwt();
  const unknown = jwt({}, { kid: 'unknown' });
  assert.equal(await verify(known), email);
  assert.equal(await verify(unknown), undefined);
  assert.equal(requests, 1);

  now += 60_000;
  assert.deepEqual(await Promise.all([verify(unknown), verify(unknown)]), [undefined, undefined]);
  assert.equal(requests, 2);
  assert.equal(await verify(unknown), undefined);
  assert.equal(requests, 2);

  now += 60_000;
  const rotatedKid = 'rotated-key';
  keys = [{ ...jwk, ...otherKey.publicKey.export({ format: 'jwk' }), kid: rotatedKid }];
  assert.equal(await verify(jwt({}, { kid: rotatedKid }, otherKey.privateKey)), email);
  assert.equal(await verify(known), undefined);
  assert.equal(requests, 3);
});

test('viewer requires Access configuration when enabled', () => {
  assert.equal(viewerConfig({}), undefined);
  assert.equal(viewerConfig({ VIEWER_PORT: '' }), undefined);
  const env = { VIEWER_PORT: '4478', VIEWER_HOSTS: 'reviewer.example.com, VIEWER.example.com ', CF_ACCESS_TEAM_DOMAIN: teamDomain, CF_ACCESS_AUD: aud };
  assert.throws(() => viewerConfig({ ...env, CF_ACCESS_TEAM_DOMAIN: undefined }), /requires CF_ACCESS_TEAM_DOMAIN and CF_ACCESS_AUD/);
  assert.throws(() => viewerConfig({ ...env, CF_ACCESS_AUD: undefined }), /requires CF_ACCESS_TEAM_DOMAIN and CF_ACCESS_AUD/);
  assert.throws(() => viewerConfig({ ...env, VIEWER_HOSTS: '' }), /requires at least one hostname/);
  assert.throws(() => viewerConfig({ ...env, VIEWER_PORT: '65536' }), /VIEWER_PORT must be a port number/);
  assert.throws(() => viewerConfig({ ...env, CF_ACCESS_TEAM_DOMAIN: issuer }), /must be a hostname/);
  assert.deepEqual(viewerConfig(env), { port: 4478, hosts: ['reviewer.example.com', 'viewer.example.com'], teamDomain, aud });
});

test('viewer and admin enforce their own request rules', async (t) => {
  const dir = fs.mkdtempSync('.viewer-test-');
  const db = new Db(dir);
  const webDist = path.resolve(dir, 'dist');
  fs.mkdirSync(webDist);
  fs.writeFileSync(path.join(webDist, 'index.html'), '<title>Dashboard</title>');
  t.after(() => {
    db.sql.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  let polls = 0;
  const deps = {
    cfg: new SettingsStore(db), host: '127.0.0.1', allowedHosts: ['admin.example.com'], port: 0, db,
    gh: { me: 'reviewer', authSource: 'gh CLI', rateLimits: new Map() },
    router: { status: () => [] },
    worker: { pausedReason: () => null },
    poller: { watcher: { watchStatus: () => [] }, status: () => ({ pausedUntil: null, pauseReason: null }), pollOnce: () => { polls++; } },
  } as unknown as Parameters<typeof createServer>[0];
  const host = 'reviewer.example.com';
  const viewer = await createServer(deps, webDist, { viewer: { hosts: [host], teamDomain, aud, fetchJwks } });
  const admin = await createServer(deps, webDist);
  t.after(async () => { await Promise.all([viewer.close(), admin.close()]); });

  const token = jwt();
  const headers = { host, 'cf-access-jwt-assertion': token };
  const me = await viewer.inject({ url: '/api/me', headers });
  assert.equal(me.statusCode, 200);
  assert.deepEqual(me.json(), { viewer: true, email });
  assert.equal(me.headers['cache-control'], 'private, no-store');
  const overview = await viewer.inject({ url: '/api/overview', headers });
  assert.equal(overview.statusCode, 200);
  assert.equal(overview.json().me, 'reviewer');
  for (const field of ['github_auth', 'providers', 'settings']) assert.equal(field in overview.json(), false);

  const index = await viewer.inject({ url: '/', headers });
  assert.equal(index.statusCode, 200);
  assert.equal(index.body, '<title>Dashboard</title>');
  const cookie = `other=value; CF_Authorization=${token}`;
  const cookieMe = await viewer.inject({ url: '/api/me', headers: { host, cookie } });
  assert.deepEqual(cookieMe.json(), { viewer: true, email });
  const invalidAssertion = await viewer.inject({ url: '/api/me', headers: { host, cookie, 'cf-access-jwt-assertion': 'invalid' } });
  assert.equal(invalidAssertion.statusCode, 403);

  for (const url of ['/', '/api/me', '/api/stream', '/unknown']) {
    const anonymous = await viewer.inject({ url, headers: { host } });
    assert.equal(anonymous.statusCode, 403, url);
    assert.deepEqual(anonymous.json(), { error: 'Sign in through the dashboard address' });
  }
  const stream = await viewer.inject({ method: 'HEAD', url: '/api/stream', headers });
  assert.equal(stream.statusCode, 200);
  assert.equal(stream.headers['content-type'], 'text/event-stream');
  assert.equal(stream.body, '');

  for (const blockedHost of ['localhost', '127.0.0.1', 'admin.example.com', 'other.example.com']) {
    const forbidden = await viewer.inject({ url: '/api/me', headers: { ...headers, host: blockedHost } });
    assert.equal(forbidden.statusCode, 403, blockedHost);
    assert.deepEqual(forbidden.json(), { error: 'forbidden host' });
  }

  for (const [method, url] of [['POST', '/api/poll'], ['PUT', '/api/settings'], ['DELETE', '/unknown']] as const) {
    const write = await viewer.inject({ method, url, headers: { ...headers, 'x-auto-reviewer': '1' } });
    assert.equal(write.statusCode, 405, `${method} ${url}`);
    assert.deepEqual(write.json(), { error: 'This dashboard is read-only' });
  }
  assert.equal(polls, 0);

  for (const url of ['/api/settings', '/api/settings/nested', '/api/%73ettings', '/api/context', '/api/context/demo/search?q=example', '/api/jobs/1/post', '/api/steps/1']) {
    const blocked = await viewer.inject({ url, headers });
    assert.equal(blocked.statusCode, 404, url);
    assert.deepEqual(blocked.json(), { error: 'not found' });
  }

  const adminMe = await admin.inject({ url: '/api/me', headers: { host: 'localhost' } });
  assert.equal(adminMe.statusCode, 200);
  assert.deepEqual(adminMe.json(), { viewer: false });
  assert.equal((await admin.inject({ url: '/api/me', headers })).statusCode, 403);
  const settings = await admin.inject({ url: '/api/settings', headers: { host: 'admin.example.com' } });
  assert.equal(settings.statusCode, 200);
  assert.equal((await admin.inject({ method: 'HEAD', url: '/api/me', headers: { host: 'localhost' } })).statusCode, 403);
  assert.equal((await admin.inject({ method: 'POST', url: '/api/poll', headers: { host: 'localhost' } })).statusCode, 403);
  assert.equal((await admin.inject({ method: 'POST', url: '/api/poll', headers: { host: 'localhost', 'x-auto-reviewer': '1' } })).statusCode, 200);
  assert.equal(polls, 1);

  const url = '/api/auto-merge';
  const adminHeaders = { host: 'localhost', 'x-auto-reviewer': '1' };
  const running = { paused: false, by: null, at: null };
  assert.deepEqual((await admin.inject({ url, headers: adminHeaders })).json(), running);
  assert.equal((await admin.inject({ method: 'POST', url, headers: { host: 'localhost' }, payload: { paused: true } })).statusCode, 403);
  for (const payload of [{}, { paused: 'true' }, { paused: null }]) {
    assert.equal((await admin.inject({ method: 'POST', url, headers: adminHeaders, payload })).statusCode, 400);
  }
  const paused = await admin.inject({ method: 'POST', url, headers: adminHeaders, payload: { paused: true } });
  assert.equal(paused.statusCode, 200);
  const state = paused.json();
  assert.deepEqual(state, { paused: true, by: '@reviewer', at: new Date(state.at).toISOString() });
  assert.deepEqual((await admin.inject({ url, headers: adminHeaders })).json(), state);
  assert.deepEqual((await viewer.inject({ url, headers })).json(), state);
  const viewerWrite = await viewer.inject({ method: 'POST', url, headers: { ...headers, 'x-auto-reviewer': '1' }, payload: { paused: false } });
  assert.equal(viewerWrite.statusCode, 405);
  assert.deepEqual((await viewer.inject({ url, headers })).json(), state);
  const continued = await admin.inject({ method: 'POST', url, headers: adminHeaders, payload: { paused: false } });
  assert.equal(continued.statusCode, 200);
  assert.deepEqual(continued.json(), running);
  assert.deepEqual((await viewer.inject({ url, headers })).json(), running);
});

test('merge queue writes share a signed viewer limit and record who reordered', async (t) => {
  const now = Date.now();
  t.mock.timers.enable({ apis: ['Date'], now });
  const dir = fs.mkdtempSync('.viewer-merge-first-test-');
  const db = new Db(dir);
  const cfg = new SettingsStore(db);
  setRepo(cfg, 'acme/api');
  setRepo(cfg, 'acm?/api');
  setRepo(cfg, 'other/*');
  const gh = {
    me: 'owner',
    octokit: {
      paginate: async (fn: (params: unknown) => Promise<{ data: unknown[] }>, params: unknown) => (await fn(params)).data,
      rest: {
        pulls: {
          get: async ({ pull_number }: { pull_number: number }) => {
            if (pull_number === 4) throw Object.assign(new Error('Not found'), { status: 404 });
            return { data: {
              title: 'Fix', state: pull_number === 3 ? 'closed' : 'open', head: { sha: 'a'.repeat(40) },
              base: { ref: pull_number === 5 ? 'release' : 'dev', repo: { full_name: 'Acme/API' } },
            } };
          },
          list: async () => ({ data: [] }),
        },
        repos: { createCommitStatus: async () => { throw Object.assign(new Error('Forbidden'), { status: 403 }); } },
      },
    },
  } as unknown as Parameters<typeof createServer>[0]['gh'];
  const mergeFirst = new MergeFirst(gh, cfg, db);
  const deps = { cfg, db, gh, mergeFirst, allowedHosts: [] } as unknown as Parameters<typeof createServer>[0];
  const host = 'reviewer.example.com';
  const webDist = path.resolve(dir, 'dist');
  const viewer = await createServer(deps, webDist, { viewer: { hosts: [host], teamDomain, aud, fetchJwks } });
  const admin = await createServer(deps, webDist);
  t.after(async () => {
    await Promise.all([viewer.close(), admin.close()]);
    db.sql.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const request = '/api/merge-first';
  const cancel = '/api/merge-first/cancel';
  const order = '/api/merge-first/order';
  const ref = { repo: 'acme/api', number: 1 };
  const reordered = { repo: 'acme/api', base: 'dev', numbers: [2, 1] };
  const headers = { host, 'cf-access-jwt-assertion': jwt(), 'x-auto-reviewer': '1' };
  const other = { ...headers, 'cf-access-jwt-assertion': jwt({ email: 'alice@example.com' }) };
  const post = (url: string, payload: object, useHeaders = headers) => viewer.inject({ method: 'POST', url, headers: useHeaders, payload });
  for (const url of [request, cancel, order]) {
    const missingHeader = await post(url, ref, { ...headers, 'x-auto-reviewer': '' });
    assert.equal(missingHeader.statusCode, 403);
    const noToken = await post(url, ref, { ...headers, 'cf-access-jwt-assertion': '' });
    assert.equal(noToken.statusCode, 403);
    assert.deepEqual(noToken.json(), { error: 'Sign in through the dashboard address' });
  }
  for (const url of ['/api/merge-all/hold', '/api/merge-first/other', '/api/merge-first/cancel/', '/api/poll']) {
    assert.equal((await post(url, ref)).statusCode, 405);
  }
  const preview = (pr: string) => `/api/merge-first/preview?pr=${encodeURIComponent(pr)}`;
  assert.equal((await viewer.inject({ url: preview('API#1'), headers: { host } })).statusCode, 403);
  for (const pr of ['https://github.com/acme/api/pull/1', 'acme/api#1', ' API#1 ']) {
    const result = await viewer.inject({ url: preview(pr), headers });
    assert.equal(result.statusCode, 200, pr);
    assert.deepEqual(result.json(), { base: 'dev', number: 1 });
  }

  const made = await post(request, { pr: 'https://github.com/acme/api/pull/1', requestedBy: 'eve@example.com' });
  assert.equal(made.statusCode, 200);
  assert.deepEqual(made.json(), {
    repo: 'acme/api', base: 'dev', number: 1, title: 'Fix', url: 'https://github.com/acme/api/pull/1',
    requestedBy: email, requestedAt: new Date(now).toISOString(), expiresAt: new Date(now + 24 * 3600_000).toISOString(),
    canCancel: true, position: 1,
  });
  assert.equal(db.get<{ requested_by: string }>('SELECT requested_by FROM merge_first')?.requested_by, email);
  const { repo, base, ...first } = made.json();
  const listing = await viewer.inject({ url: request, headers: other });
  assert.deepEqual(listing.json(), {
    hours: 24,
    branches: ['main', 'dev'],
    queues: [{ repo, base, orderChangedBy: null, orderChangedAt: null, items: [{ ...first, canCancel: false }] }],
    statusError: null,
  });
  assert.ok((await admin.inject({ url: request, headers: { host: 'localhost' } })).json().statusError);
  const wrongAsker = await post(cancel, ref, other);
  assert.equal(wrongAsker.statusCode, 403);
  assert.deepEqual(wrongAsker.json(), { error: `Only ${email} or the dashboard owner can cancel this` });
  const second = await post(request, { pr: 'acme/api#2' }, other);
  assert.equal(second.statusCode, 200);
  assert.equal(second.json().position, 2);
  const conflict = await post(request, ref, other);
  assert.equal(conflict.statusCode, 409);
  assert.deepEqual(conflict.json(), { error: '#1 is already in the merge queue for dev' });
  const stale = await post(order, { ...reordered, numbers: [1, 4] }, other);
  assert.equal(stale.statusCode, 409);
  assert.deepEqual(stale.json(), { error: 'The merge queue changed. Reload and try again.' });
  assert.equal((await post(order, reordered, other)).statusCode, 200);
  const ordered = (await viewer.inject({ url: request, headers: other })).json().queues[0];
  assert.deepEqual(ordered.items.map((item: { number: number; position: number }) => [item.number, item.position]), [[2, 1], [1, 2]]);
  assert.equal(ordered.orderChangedBy, 'alice@example.com');
  assert.equal(ordered.orderChangedAt, new Date(now).toISOString());
  assert.equal((await post(cancel, ref)).statusCode, 200);
  assert.equal((await post(cancel, ref)).statusCode, 404);
  assert.equal((await post(cancel, { ...ref, number: 2 }, other)).statusCode, 200);
  for (const payload of [{ ...ref, number: 3 }, { ...ref, number: 4 }, { ...ref, repo: 'acme/other' }]) {
    assert.equal((await post(request, payload)).statusCode, 404);
  }
  assert.equal((await post(request, { pr: 'acme/api#0' })).statusCode, 400);
  assert.equal((await post(request, { pr: 'https://notgithub.com/acme/api/pull/1' })).statusCode, 400);

  const adminHeaders = { host: 'localhost', 'x-auto-reviewer': '1' };
  const adminRequest = await admin.inject({ method: 'POST', url: request, headers: adminHeaders, payload: { pr: 'API#1' } });
  assert.equal(adminRequest.statusCode, 200);
  assert.equal(adminRequest.json().repo, 'acme/api');
  assert.equal(adminRequest.json().requestedBy, '@owner');
  const adminOrder = await admin.inject({ method: 'POST', url: order, headers: adminHeaders, payload: { ...reordered, numbers: [1] } });
  assert.equal(adminOrder.statusCode, 200);
  assert.equal((await admin.inject({ url: request, headers: adminHeaders })).json().queues[0].orderChangedBy, '@owner');
  assert.equal((await post(cancel, ref)).statusCode, 403);
  assert.equal((await admin.inject({ method: 'POST', url: cancel, headers: adminHeaders, payload: ref })).statusCode, 200);

  const rateHeaders = { ...headers, 'cf-access-jwt-assertion': jwt({ email: 'bob@example.com' }) };
  const paths = [request, cancel, order];
  for (let i = 0; i < 20; i++) assert.equal((await post(paths[i % paths.length], {}, rateHeaders)).statusCode, 400);
  for (const url of paths) assert.equal((await post(url, ref, rateHeaders)).statusCode, 429);
  assert.equal((await post(request, ref, other)).statusCode, 200);
  t.mock.timers.setTime(now + 3600_000);
  rateHeaders['cf-access-jwt-assertion'] = jwt({ email: 'bob@example.com' });
  assert.equal((await post(cancel, ref, rateHeaders)).statusCode, 403);

  setRepo(cfg, 'other/api');
  for (const [pr, code, error] of [
    ['docs#1', 404, 'No repo named docs in Settings'],
    ['api#1', 400, 'api matches acme/api and other/api: use owner/repo#123'],
    ['acme/api#5', 400, 'Only PRs into main or dev can be queued'],
  ] as const) {
    const lookedUp = await viewer.inject({ url: preview(pr), headers: rateHeaders });
    assert.equal(lookedUp.statusCode, code, pr);
    assert.deepEqual(lookedUp.json(), { error });
    const added = await admin.inject({ method: 'POST', url: request, headers: adminHeaders, payload: { pr } });
    assert.equal(added.statusCode, code, pr);
    assert.deepEqual(added.json(), { error });
  }
  assert.ok(cfg.update({ ...cfg.all, schedule: { ...cfg.schedule, mergeQueueBranches: ['dev', 'release'] } }).ok);
  assert.deepEqual((await viewer.inject({ url: request, headers: rateHeaders })).json().branches, ['dev', 'release']);
});
