import assert from 'node:assert/strict';
import fs from 'node:fs';
import { get as httpGet, type IncomingHttpHeaders, type IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { brotliCompressSync, brotliDecompressSync, gunzipSync, gzipSync } from 'node:zlib';
import { Db } from '../src/db.ts';
import { startServer } from '../src/server/app.ts';
import { SettingsStore } from '../src/settings.ts';

describe('dashboard response compression and caching', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'prr-server-perf-'));
  const db = new Db(dir);
  const webDist = path.join(dir, 'dist');
  const assetPath = '/assets/app-1234abcd.js';
  const script = 'console.log(42);\n'.repeat(100);
  const index = '<!doctype html><title>Dashboard</title>';
  let app: Awaited<ReturnType<typeof startServer>> | undefined;
  let base = '';

  // Node's HTTP client gives us the encoded bytes and leaves Accept-Encoding unset by default.
  const get = async (url: string, headers: IncomingHttpHeaders = {}) => {
    const response = await new Promise<IncomingMessage>((resolve, reject) => {
      httpGet(`${base}${url}`, { headers }, resolve).on('error', reject);
    });
    const chunks: Buffer[] = [];
    for await (const chunk of response) chunks.push(chunk);
    return { status: response.statusCode, headers: response.headers, body: Buffer.concat(chunks) };
  };

  before(async () => {
    for (let i = 1; i <= 5; i++) {
      const job = db.insertJob({
        repo: 'owner/repo', pr_number: i, pr_title: `PR ${i}`, pr_url: 'u', author: 'a', head_sha: String(i).padStart(40, '0'), base_sha: 'b',
        since_sha: null, mode: 'publish', source: 'request', dry_run: 0, state: 'queued', additions: 1, deletions: 0, changed_files: 1,
      });
      db.setState(job.id, 'done', { review_state: 'COMMENTED' });
    }

    fs.mkdirSync(path.join(webDist, 'assets'), { recursive: true });
    fs.writeFileSync(path.join(webDist, 'index.html'), index);
    const asset = path.join(webDist, assetPath);
    fs.writeFileSync(asset, script);
    fs.writeFileSync(`${asset}.br`, brotliCompressSync(script));
    fs.writeFileSync(`${asset}.gz`, gzipSync(script));

    const deps = { cfg: new SettingsStore(db), host: '127.0.0.1', allowedHosts: [], port: 0, db } as unknown as Parameters<typeof startServer>[0];
    app = await startServer(deps, webDist);
    base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
  });

  after(async () => {
    await app?.close();
    db.sql.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('compresses large JSON with the accepted encoding and preserves its contents', async () => {
    const plain = await get('/api/history');
    assert.equal(plain.status, 200);
    assert.equal(plain.headers['content-encoding'], undefined);
    assert.equal(plain.headers.vary, 'accept-encoding');
    assert.ok(plain.body.length > 1024);
    const expected = JSON.parse(plain.body.toString());
    assert.equal(expected.total, 5);

    const br = await get('/api/history', { 'accept-encoding': 'br, gzip' });
    assert.equal(br.status, 200);
    assert.equal(br.headers['content-encoding'], 'br');
    assert.equal(br.headers['content-length'], String(br.body.length));
    assert.equal(br.headers.vary, 'accept-encoding');
    assert.deepEqual(JSON.parse(brotliDecompressSync(br.body).toString()), expected);

    const gz = await get('/api/history', { 'accept-encoding': 'gzip' });
    assert.equal(gz.status, 200);
    assert.equal(gz.headers['content-encoding'], 'gzip');
    assert.equal(gz.headers['content-length'], String(gz.body.length));
    assert.equal(gz.headers.vary, 'accept-encoding');
    assert.deepEqual(JSON.parse(gunzipSync(gz.body).toString()), expected);
  });

  it('honors explicit refusals of encodings even when a wildcard is present', async () => {
    const gzipOnly = await get('/api/history', { 'accept-encoding': 'br;q=0, *;q=0.5' });
    assert.equal(gzipOnly.headers['content-encoding'], 'gzip');
    const plain = await get('/api/history', { 'accept-encoding': 'br;q=0, gzip;q=0, *' });
    assert.equal(plain.headers['content-encoding'], undefined);
  });

  it('leaves small JSON responses plain', async () => {
    const small = await get('/api/jobs?active=1', { 'accept-encoding': 'br, gzip' });
    assert.equal(small.status, 200);
    assert.equal(small.headers['content-encoding'], undefined);
    assert.equal(small.body.toString(), '[]');
  });

  it('serves pre-compressed hashed assets with immutable caching', async () => {
    const plain = await get(assetPath);
    assert.equal(plain.status, 200);
    assert.equal(plain.headers['cache-control'], 'public, max-age=31536000, immutable');
    assert.equal(plain.body.toString(), script);

    const br = await get(assetPath, { 'accept-encoding': 'br' });
    assert.equal(br.status, 200);
    assert.equal(br.headers['content-encoding'], 'br');
    assert.equal(br.headers['cache-control'], plain.headers['cache-control']);
    assert.equal(br.headers.vary, 'accept-encoding');
    assert.equal(brotliDecompressSync(br.body).toString(), script);

    const gz = await get(assetPath, { 'accept-encoding': 'gzip' });
    assert.equal(gz.status, 200);
    assert.equal(gz.headers['content-encoding'], 'gzip');
    assert.equal(gz.headers['cache-control'], plain.headers['cache-control']);
    assert.equal(gunzipSync(gz.body).toString(), script);
  });

  it('revalidates the index for both direct and fallback requests', async () => {
    for (const url of ['/index.html', '/dashboard-route']) {
      const page = await get(url);
      assert.equal(page.status, 200);
      assert.equal(page.headers['cache-control'], 'no-cache');
      assert.equal(page.body.toString(), index);
      assert.ok(page.headers.etag);

      const cached = await get(url, { 'if-none-match': page.headers.etag });
      assert.equal(cached.status, 304);
      assert.equal(cached.headers['cache-control'], 'no-cache');
      assert.equal(cached.body.length, 0);
    }
  });
});
