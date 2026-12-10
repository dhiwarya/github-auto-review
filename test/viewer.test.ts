import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { Db } from '../src/db.ts';
import { createAccessVerifier } from '../src/server/access.ts';
import { createServer } from '../src/server/app.ts';
import { viewerConfig } from '../src/server/viewer-config.ts';
import { SettingsStore } from '../src/settings.ts';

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
});
