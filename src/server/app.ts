import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { brotliCompress, constants, gzip } from 'node:zlib';
import fastifyStatic from '@fastify/static';
import Fastify, { type FastifyRequest } from 'fastify';
import { bus } from '../bus.ts';
import { SettingsStore } from '../settings.ts';
import { RepoSchema } from '../settings-schema.ts';
import { queryTerms } from '../context/query.ts';
import type { ContextStore } from '../context/store.ts';
import type { Db } from '../db.ts';
import type { RepoCache } from '../git/mirror.ts';
import type { GitHub } from '../github/client.ts';
import { getPr } from '../github/prs.ts';
import type { Poller } from '../jobs/poller.ts';
import type { MergeAll } from '../jobs/merge-all.ts';
import { MergeFirstError, type MergeFirst, type MergeFirstRow } from '../jobs/merge-first.ts';
import { MergePause } from '../jobs/merge-pause.ts';
import type { PrTracker } from '../jobs/prs.ts';
import type { QuestionWatcher } from '../jobs/questions.ts';
import type { Worker } from '../jobs/worker.ts';
import type { Router } from '../llm/router.ts';
import { PostRefused, type ReviewPipeline } from '../review/pipeline.ts';
import { REVIEW_TYPES, type AutoMergeState, type DashboardIdentity, type HistoryPage, type Job, type JobDetail, type JobState, type LeaderboardKind, type MergeFirstPage, type MergeFirstRequest, type Overview, type PrRereviewResult, type StreamMessage, type ViewerOverview } from '../types.ts';
import { createAccessVerifier } from './access.ts';
import { leaderboard } from './leaderboard.ts';
import { usageSummary } from './usage.ts';

interface Deps {
  cfg: SettingsStore;
  host: string;
  // Host names besides this machine's own that may open the dashboard, such as its
  // Tailscale name when Tailscale Serve proxies it.
  allowedHosts: string[];
  port: number;
  db: Db;
  gh: GitHub;
  router: Router;
  worker: Worker;
  poller: Poller;
  pipeline: ReviewPipeline;
  context: ContextStore;
  cache: RepoCache;
  prs: PrTracker;
  questions: QuestionWatcher;
  mergeAll?: MergeAll;
  mergeFirst?: MergeFirst;
}

interface ServerOptions {
  viewer?: { hosts: string[]; teamDomain: string; aud: string; fetchJwks?: typeof fetch };
}

// Uploaded context: markdown and plain text, up to 20 MB and 3,000 files at a time.
const UPLOAD_BYTES = 20 * 1024 * 1024;
const UPLOAD_FILES = 3000;
const UPLOADABLE = /\.(md|mdx|markdown|txt)$/i;

const WEB_DIST = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../web/dist');
const brotliAsync = promisify(brotliCompress);
const gzipAsync = promisify(gzip);
const viewerBlockedPath = /^\/api\/(?:(?:settings|context|steps)(?:\/|$)|jobs\/[^/]+\/post(?:\/|$))/;
const viewerCacheControl = 'private, no-store';
const mergeFirstPaths = new Set(['/api/merge-first', '/api/merge-first/cancel', '/api/merge-first/order']);

function acceptedCompression(header: string): 'br' | 'gzip' | undefined {
  const accepted = new Map<string, boolean>();
  for (const entry of header.toLowerCase().split(',')) {
    const [coding, ...params] = entry.split(';').map((part) => part.trim());
    const weight = params.find((param) => param.startsWith('q='));
    const quality = weight === undefined ? 1 : Number(weight.slice(2));
    accepted.set(coding, quality > 0 && quality <= 1);
  }
  const wildcard = accepted.get('*');
  if (accepted.get('br') ?? wildcard) return 'br';
  if (accepted.get('gzip') ?? wildcard) return 'gzip';
}

export function overview({ cfg, db, gh, router, worker, poller }: Deps): Overview {
  const counts = { queued: 0, running: 0, waiting: 0, done: 0, failed: 0, cancelled: 0, skipped: 0 } as Record<JobState, number>;
  for (const r of db.all<{ state: JobState; n: number }>('SELECT state, COUNT(*) AS n FROM jobs GROUP BY state')) counts[r.state] = r.n;
  return {
    me: gh.me,
    github_auth: gh.authSource,
    settings: { provider: cfg.models.provider, fallbackToOther: cfg.models.fallbackToOther, doubleCheck: cfg.models.doubleCheck },
    repos: cfg.repos.map((r) => ({ repo: r.repo, enabled: r.enabled, dryRun: r.dryRun, mode: r.mode, profile: r.profile, reviews: REVIEW_TYPES.filter((t) => r.reviews[t]) })),
    needs_setup: cfg.needsSetup,
    counts,
    last_poll_at: db.getKv('last_poll_at'),
    next_poll_at: db.getKv('next_poll_at'),
    last_poll_error: db.getKv('last_poll_error'),
    providers: router.status(),
    paused_reason: worker.pausedReason(),
    github: {
      limits: ['core', 'graphql', 'search'].flatMap((r) => (gh.rateLimits.has(r) ? [gh.rateLimits.get(r)!] : [])),
      watching: poller.watcher.watchStatus(),
      paused_until: poller.status().pausedUntil,
      pause_reason: poller.status().pauseReason,
      last_cycle: JSON.parse(db.getKv('last_poll_stats') ?? 'null'),
    },
  };
}

function viewerOverview({ me, repos, needs_setup, counts, last_poll_at, last_poll_error, paused_reason, github }: Overview): ViewerOverview {
  return {
    me,
    repos: repos.map(({ repo, enabled, dryRun }) => ({ repo, enabled, dryRun })),
    needs_setup,
    counts,
    last_poll_at,
    last_poll_error: last_poll_error ? 'Last check failed' : null,
    paused_reason: paused_reason ? 'Reviews are paused' : null,
    github: { paused_until: github.paused_until },
  };
}

// "https://github.com/owner/repo/pull/12" or "owner/repo#12"
function parsePrRef(input: string, strictUrl = false): { repo: string; number: number } | null {
  const pattern = strictUrl
    ? /^https?:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/pull\/(\d+)\/?(?:[?#].*)?$/
    : /github\.com\/([\w.-]+\/[\w.-]+)\/pull\/(\d+)/;
  const url = pattern.exec(input.trim());
  if (url) return { repo: url[1], number: Number(url[2]) };
  const short = /^([\w.-]+\/[\w.-]+)#(\d+)$/.exec(input.trim());
  return short ? { repo: short[1], number: Number(short[2]) } : null;
}

const isRepoRef = (repo: unknown): repo is string => typeof repo === 'string' && /^[\w.-]+\/[\w.-]+$/.test(repo);
const isPrNumber = (number: unknown): number is number => typeof number === 'number' && Number.isSafeInteger(number) && number > 0;

function mergeFirstRef(body: { repo?: unknown; number?: unknown; pr?: unknown } | undefined, cfg?: SettingsStore) {
  if (!cfg || body?.pr === undefined) {
    if (!isRepoRef(body?.repo) || !isPrNumber(body?.number)) return null;
    return { repo: body.repo, number: body.number };
  }
  if (typeof body.pr !== 'string') return null;
  const full = parsePrRef(body.pr, true);
  if (full) return isPrNumber(full.number) ? full : null;

  const short = /^([\w.-]+)#(\d+)$/.exec(body.pr.trim());
  if (!short) return null;
  const [, name, digits] = short;
  const number = Number(digits);
  if (!isPrNumber(number)) return null;
  const matches = cfg.repos.map((entry) => entry.repo).filter((repo) => isRepoRef(repo)
    && repo.slice(repo.indexOf('/') + 1).toLowerCase() === name.toLowerCase());
  if (!matches.length) throw new MergeFirstError(404, `No repo named ${name} in Settings`);
  if (matches.length > 1) {
    const names = new Intl.ListFormat('en', { type: 'conjunction' }).format(matches);
    throw new MergeFirstError(400, `${name} matches ${names}: use owner/repo#123`);
  }
  return { repo: matches[0], number };
}

function mergeFirstEntry(row: MergeFirstRow, by: string, admin: boolean): MergeFirstRequest {
  return {
    number: row.number,
    title: row.title,
    url: `https://github.com/${row.repo}/pull/${row.number}`,
    requestedBy: row.requested_by,
    requestedAt: row.requested_at,
    expiresAt: row.expires_at,
    canCancel: admin || row.requested_by === by,
    position: row.position,
  };
}

export async function createServer(deps: Deps, webDist = WEB_DIST, { viewer }: ServerOptions = {}) {
  const { cfg, db, gh, worker, poller } = deps;
  // The dashboard holds a live-updates connection open; closing must not wait for it.
  const app = Fastify({ logger: false, forceCloseConnections: true });
  if (viewer) {
    const allowed = new Set(viewer.hosts.map((host) => host.toLowerCase()));
    const verifyAccess = createAccessVerifier(viewer.teamDomain, viewer.aud, viewer.fetchJwks);
    const mergeFirstPosts = new Map<string, number[]>();
    app.decorateRequest('viewerEmail', null);
    app.addHook('onRequest', async (req, reply) => {
      const hostname = (req.headers.host ?? '').replace(/:\d+$/, '').toLowerCase();
      if (!allowed.has(hostname)) return reply.code(403).send({ error: 'forbidden host' });
      const rawPath = req.url.startsWith('/') ? req.url.split(/[?#]/, 1)[0] : URL.parse(req.url)?.pathname ?? '';
      const mergeFirstPost = req.method === 'POST' && mergeFirstPaths.has(rawPath) && req.routeOptions.url === rawPath;
      if (req.method !== 'GET' && req.method !== 'HEAD' && !mergeFirstPost) {
        return reply.header('allow', 'GET, HEAD').code(405).send({ error: 'This dashboard is read-only' });
      }

      if (viewerBlockedPath.test(req.routeOptions.url ?? '') || viewerBlockedPath.test(decodeURI(rawPath))) {
        return reply.code(404).send({ error: 'not found' });
      }

      const assertion = req.headers['cf-access-jwt-assertion'];
      const cookie = req.headers.cookie?.match(/(?:^|;\s*)CF_Authorization=([^;]*)/)?.[1];
      const email = await verifyAccess(assertion === undefined ? cookie : typeof assertion === 'string' ? assertion : undefined);
      if (!email) return reply.code(403).send({ error: 'Sign in through the dashboard address' });
      req.setDecorator('viewerEmail', email);
      if (mergeFirstPost) {
        if (req.headers['x-auto-reviewer'] !== '1') return reply.code(403).send({ error: 'missing header' });
        const now = Date.now();
        const cutoff = now - 3600_000;
        for (const [key, times] of mergeFirstPosts) {
          if (times.at(-1)! <= cutoff) mergeFirstPosts.delete(key);
        }
        const key = email.toLowerCase();
        const times = (mergeFirstPosts.get(key) ?? []).filter((time) => time > cutoff);
        if (times.length >= 20) return reply.code(429).send({ error: 'Too many merge-first requests. Try again later.' });
        times.push(now);
        mergeFirstPosts.set(key, times);
      }
    });
  } else {
    const allowed = new Set(['127.0.0.1', 'localhost', '[::1]', ...deps.allowedHosts.map((h) => h.toLowerCase())]);

    // The dashboard is for this machine (plus any ALLOWED_HOSTS) only. Checking Host blocks DNS-rebinding pages (on any
    // port, since Docker can publish it on another one), and requiring a custom header on
    // writes blocks other websites from posting to the API.
    app.addHook('onRequest', async (req, reply) => {
      const hostname = (req.headers.host ?? '').replace(/:\d+$/, '').toLowerCase();
      if (!allowed.has(hostname)) return reply.code(403).send({ error: 'forbidden host' });
      if (req.method !== 'GET' && req.headers['x-auto-reviewer'] !== '1') return reply.code(403).send({ error: 'missing header' });
    });
  }

  app.addHook('onSend', async (req, reply, payload) => {
    if (viewer) reply.header('cache-control', viewerCacheControl);
    if (!req.url.startsWith('/api/') || req.url.split('?', 1)[0] === '/api/stream') return payload;
    if (typeof payload !== 'string' && !Buffer.isBuffer(payload)) return payload;
    if (Buffer.byteLength(payload) < 1024 || reply.hasHeader('content-encoding')) return payload;
    const contentType = String(reply.getHeader('content-type') ?? '');
    if (!/^application\/(?:[^;\s/]+\+)?json(?:\s*;|$)/i.test(contentType)) return payload;

    const vary = String(reply.getHeader('vary') ?? '');
    if (!vary.toLowerCase().split(',').some((field) => ['accept-encoding', '*'].includes(field.trim()))) {
      reply.header('vary', vary ? `${vary}, accept-encoding` : 'accept-encoding');
    }
    const encoding = acceptedCompression(req.headers['accept-encoding'] ?? '');
    if (!encoding) return payload;
    const compressed = encoding === 'br'
      ? await brotliAsync(payload, { params: { [constants.BROTLI_PARAM_QUALITY]: 4 } })
      : await gzipAsync(payload, { level: 6 });
    reply.header('content-encoding', encoding);
    reply.removeHeader('content-length');
    return compressed;
  });

  const dashboardOverview = () => viewer ? viewerOverview(overview(deps)) : overview(deps);
  app.get('/api/overview', async () => dashboardOverview());
  app.get('/api/me', async (req): Promise<DashboardIdentity> => viewer
    ? { viewer: true, email: req.getDecorator<string>('viewerEmail') }
    : { viewer: false });

  // Lists leave out the long text (the review, its policy and report); a job's page loads it.
  const light = (j: Job): Job => {
    const { review_body: _body, review_policy: _policy, review_report: _report, ...rest } = db.withCounts(j);
    return { ...rest, review_body: null };
  };
  const ACTIVE_SQL = `state IN ('queued', 'running', 'waiting')`;

  // ?active=1: only queued, running and waiting jobs.
  app.get<{ Querystring: { limit?: string; active?: string } }>('/api/jobs', async (req) => {
    const limit = Math.min(Number(req.query.limit ?? 200) || 200, 1000);
    return db.all<Job>(`SELECT * FROM jobs ${req.query.active === '1' ? `WHERE ${ACTIVE_SQL}` : ''} ORDER BY id DESC LIMIT ?`, limit).map(light);
  });

  // Finished jobs, newest first, one page at a time.
  app.get<{ Querystring: { page?: string; size?: string } }>('/api/history', async (req) => {
    const size = Math.min(Math.max(Number(req.query.size) || 25, 1), 200);
    const total = db.get<{ n: number }>(`SELECT COUNT(*) AS n FROM jobs WHERE NOT ${ACTIVE_SQL}`)!.n;
    const pages = Math.max(1, Math.ceil(total / size));
    const page = Math.min(Math.max(Math.floor(Number(req.query.page) || 1), 1), pages);
    const jobs = db.all<Job>(`SELECT * FROM jobs WHERE NOT ${ACTIVE_SQL} ORDER BY id DESC LIMIT ? OFFSET ?`, size, (page - 1) * size).map(light);
    return { jobs, total, page, size } satisfies HistoryPage;
  });

  app.get<{ Params: { id: string } }>('/api/jobs/:id', async (req, reply) => {
    const job = db.job(Number(req.params.id));
    if (!job) return reply.code(404).send({ error: 'not found' });
    const steps = db.steps(job.id);
    return {
      job: db.withCounts(job),
      findings: db.findings(job.id),
      events: db.events(job.id),
      runs: db.runs(job.id),
      evidence: db.evidence(job.id),
      steps: viewer ? steps.map((step) => ({ ...step, detail_chars: 0 })) : steps,
    } satisfies JobDetail;
  });

  // Every reviewed PR: your review as it stands on GitHub, the PR's state, and auto-merge.
  app.get('/api/prs', async () => deps.prs.rows());

  app.get('/api/questions', async () => deps.questions.rows());

  const mergePause = new MergePause(db);
  const autoMergeState = (): AutoMergeState => {
    const pause = mergePause.paused();
    return pause ? { paused: true, ...pause } : { paused: false, by: null, at: null };
  };
  app.get('/api/auto-merge', async () => autoMergeState());
  if (!viewer) {
    app.post<{ Body: { paused?: unknown } }>('/api/auto-merge', async (req, reply) => {
      const paused = req.body?.paused;
      if (typeof paused !== 'boolean') return reply.code(400).send({ error: 'Send paused as a boolean' });
      const by = `@${gh.me}`;
      mergePause.set(paused, by);
      console.log(`[auto-merge] ${paused ? 'paused' : 'continued'} by ${by}`);
      bus.prsChanged();
      return autoMergeState();
    });
  }

  // Every open PR in repos where "Merge approved PRs" is on, and what it merged lately.
  app.get('/api/merge-all', async (_req, reply) => {
    if (!deps.mergeAll) return reply.code(404).send({ error: 'Not available' });
    return deps.mergeAll.page();
  });

  // Hold or resume the merger for one PR. Resuming also retries a failure.
  app.post<{ Body: { repo?: unknown; number?: unknown; hold?: unknown } }>('/api/merge-all/hold', async (req, reply) => {
    const { repo, number, hold } = req.body ?? {};
    if (typeof repo !== 'string' || typeof number !== 'number' || typeof hold !== 'boolean') return reply.code(400).send({ error: 'Send repo, number and hold' });
    if (!deps.mergeAll?.setHold(repo, number, hold)) return reply.code(404).send({ error: "That PR hasn't been checked on GitHub yet" });
    return { ok: true };
  });

  const mergeFirstAsker = (req: FastifyRequest) => viewer
    ? req.getDecorator<string>('viewerEmail')
    : `@${gh.me}`;

  app.get('/api/merge-first', async (req): Promise<MergeFirstPage> => {
    const by = mergeFirstAsker(req);
    return {
      hours: cfg.schedule.mergeFirstHours,
      branches: cfg.schedule.mergeQueueBranches,
      queues: (deps.mergeFirst?.queues() ?? []).map((queue) => ({
        repo: queue.repo,
        base: queue.base_ref,
        orderChangedBy: queue.order_changed_by,
        orderChangedAt: queue.order_changed_at,
        items: queue.items.map((row) => mergeFirstEntry(row, by, !viewer)),
      })),
      statusError: viewer ? null : deps.mergeFirst?.statusError ?? null,
    };
  });

  app.get<{ Querystring: { pr?: unknown } }>('/api/merge-first/preview', async (req, reply) => {
    try {
      const ref = mergeFirstRef(req.query, cfg);
      if (!ref) return reply.code(400).send({ error: 'Use a PR link, owner/repo#123, or repo#123' });
      if (!deps.mergeFirst) return reply.code(404).send({ error: 'Not available' });
      const pr = await deps.mergeFirst.openPr(ref.repo, ref.number);
      return { base: pr.baseRef, number: pr.number };
    } catch (err) {
      if (err instanceof MergeFirstError) return reply.code(err.statusCode).send({ error: err.message });
      throw err;
    }
  });

  app.post<{ Body: { repo?: unknown; number?: unknown; pr?: unknown } }>('/api/merge-first', async (req, reply) => {
    try {
      const ref = mergeFirstRef(req.body, cfg);
      if (!ref) return reply.code(400).send({ error: 'Use a PR link, owner/repo#123, or repo#123' });
      if (!deps.mergeFirst) return reply.code(404).send({ error: 'Not available' });
      const by = mergeFirstAsker(req);
      const first = await deps.mergeFirst.request({ ...ref, by });
      return { repo: first.repo, base: first.base_ref, ...mergeFirstEntry(first, by, !viewer) };
    } catch (err) {
      if (err instanceof MergeFirstError) return reply.code(err.statusCode).send({ error: err.message });
      throw err;
    }
  });

  app.post<{ Body: { repo?: unknown; number?: unknown; base?: unknown } }>('/api/merge-first/cancel', async (req, reply) => {
    const ref = mergeFirstRef(req.body);
    const base = req.body?.base;
    if (!ref || (base !== undefined && typeof base !== 'string')) return reply.code(400).send({ error: 'Send repo and number' });
    if (!deps.mergeFirst) return reply.code(404).send({ error: 'Not available' });
    try {
      await deps.mergeFirst.cancel({ ...ref, base, by: mergeFirstAsker(req), admin: !viewer });
      return { ok: true };
    } catch (err) {
      if (err instanceof MergeFirstError) return reply.code(err.statusCode).send({ error: err.message });
      throw err;
    }
  });

  app.post<{ Body: { repo?: unknown; base?: unknown; numbers?: unknown } }>('/api/merge-first/order', async (req, reply) => {
    const { repo, base, numbers } = req.body ?? {};
    if (!isRepoRef(repo) || typeof base !== 'string' || !base || !Array.isArray(numbers) || !numbers.every(isPrNumber)) {
      return reply.code(400).send({ error: 'Send repo, base and an array of PR numbers' });
    }
    if (!deps.mergeFirst) return reply.code(404).send({ error: 'Not available' });
    try {
      await deps.mergeFirst.reorder({ repo, base, numbers, by: mergeFirstAsker(req) });
      return { ok: true };
    } catch (err) {
      if (err instanceof MergeFirstError) return reply.code(err.statusCode).send({ error: err.message });
      throw err;
    }
  });

  // Hold or resume auto-merge for one PR. Resuming also retries a failed merge.
  app.post<{ Body: { repo?: unknown; number?: unknown; hold?: unknown } }>('/api/prs/hold', async (req, reply) => {
    const { repo, number, hold } = req.body ?? {};
    if (typeof repo !== 'string' || typeof number !== 'number' || typeof hold !== 'boolean') return reply.code(400).send({ error: 'Send repo, number and hold' });
    if (!deps.prs.setHold(repo, number, hold)) return reply.code(404).send({ error: "That PR hasn't been checked on GitHub yet" });
    return { ok: true };
  });

  app.post<{ Body: { prs?: unknown } }>('/api/prs/rereview', async (req, reply) => {
    const prs = req.body?.prs;
    if (!Array.isArray(prs) || prs.length < 1 || prs.length > 50) return reply.code(400).send({ error: 'Send 1 to 50 PRs' });
    const valid = prs.every((pr: unknown): pr is Pick<PrRereviewResult, 'repo' | 'number'> =>
      !!pr && typeof pr === 'object' && 'repo' in pr && typeof pr.repo === 'string' && 'number' in pr && typeof pr.number === 'number');
    if (!valid) return reply.code(400).send({ error: 'Send repo and number for each PR' });

    const results: PrRereviewResult[] = [];
    for (const { repo, number } of prs) {
      try {
        const { status, job, message } = await poller.rereviewOutdated(repo, number);
        results.push({ repo, number, status, jobId: job?.id ?? null, message });
      } catch (err) {
        results.push({ repo, number, status: 'error', jobId: null, message: err instanceof Error ? err.message : String(err) });
      }
    }
    if (results.some((r) => r.status === 'queued')) bus.prsChanged();
    return { results };
  });

  // A step's full text (command output, a tool's result), loaded when you open it.
  app.get<{ Params: { id: string } }>('/api/steps/:id', async (req) => ({ detail: db.stepDetail(Number(req.params.id)) }));

  app.post<{ Body: { pr?: string; reviews?: unknown } }>('/api/jobs', async (req, reply) => {
    const ref = parsePrRef(req.body?.pr ?? '');
    if (!ref) return reply.code(400).send({ error: 'Use a PR link or owner/repo#123' });
    // Optional: the reviews to run on this PR, instead of the repo's usual set.
    const asked = req.body?.reviews;
    const reviews = Array.isArray(asked) ? REVIEW_TYPES.filter((r) => asked.includes(r)) : undefined;
    if (reviews && !reviews.length) return reply.code(400).send({ error: 'Pick at least one review' });
    if (!cfg.isRepoAllowed(ref.repo)) return reply.code(400).send({ error: cfg.entryFor(ref.repo) ? `Reviews are switched off for ${ref.repo} in Settings` : `${ref.repo} isn't in your repos list (add it in Settings)` });
    try {
      const pr = await getPr(gh, ref.repo, ref.number);
      if (pr.state !== 'open') return reply.code(400).send({ error: 'That PR is not open' });
      return poller.enqueue(pr, 'manual', reviews);
    } catch (err) {
      return reply.code(400).send({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.post<{ Params: { id: string } }>('/api/jobs/:id/retry', async (req) => {
    worker.retry(Number(req.params.id));
    return { ok: true };
  });

  app.post<{ Params: { id: string } }>('/api/jobs/:id/recheck', async (req, reply) => {
    try {
      return await poller.recheckFromDashboard(Number(req.params.id));
    } catch (err) {
      return reply.code(409).send({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.post<{ Params: { id: string } }>('/api/jobs/:id/full-review', async (req, reply) => {
    try { return await poller.fullReviewFromDashboard(Number(req.params.id)); }
    catch (err) { return reply.code(400).send({ error: err instanceof Error ? err.message : String(err) }); }
  });

  app.post<{ Params: { id: string } }>('/api/jobs/:id/cancel', async (req) => {
    worker.cancel(Number(req.params.id), 'cancelled from the dashboard');
    return { ok: true };
  });

  // Posting a dry-run review: first what it would do, then doing it.
  app.get<{ Params: { id: string } }>('/api/jobs/:id/post', async (req, reply) => {
    try {
      return await deps.pipeline.previewPost(Number(req.params.id));
    } catch (err) {
      return reply.code(err instanceof PostRefused ? 409 : 500).send({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.post<{ Params: { id: string }; Body: { mode?: string; allowPartial?: boolean } }>('/api/jobs/:id/post', async (req, reply) => {
    const mode = req.body?.mode;
    if (mode !== 'draft' && mode !== 'publish') return reply.code(400).send({ error: 'mode must be draft or publish' });
    try {
      return await deps.pipeline.postDryRun(Number(req.params.id), mode, req.body?.allowPartial === true);
    } catch (err) {
      return reply.code(err instanceof PostRefused ? 409 : 500).send({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.post('/api/poll', async () => {
    void poller.pollOnce();
    return { ok: true };
  });

  app.post<{ Params: { provider: string } }>('/api/providers/:provider/reset', async (req, reply) => {
    const p = req.params.provider;
    if (p !== 'claude' && p !== 'codex') return reply.code(400).send({ error: 'unknown provider' });
    deps.router.clear(p);
    return { ok: true };
  });

  // All settings, edited from the dashboard. A save is validated as a whole, stored in the
  // database, and applies to the running app straight away.
  // `newRepo` is a repo entry as it starts out, for the dashboard's "Add repository".
  app.get('/api/settings', async () => ({ settings: cfg.all, defaults: SettingsStore.defaults(), newRepo: RepoSchema.parse({ repo: 'owner/repo' }) }));

  app.put<{ Body: unknown }>('/api/settings', async (req, reply) => {
    const previousBranches = cfg.schedule.mergeQueueBranches;
    const result = cfg.update(req.body);
    if (!result.ok) return reply.code(400).send({ error: 'Some settings need fixing', issues: result.issues });
    if (JSON.stringify(previousBranches) !== JSON.stringify(cfg.schedule.mergeQueueBranches)) bus.prsChanged();
    console.log('[settings] saved');
    deps.context.prune(cfg.contextSets.map((c) => c.id));
    return { settings: result.settings };
  });

  // Repo context: the markdown baseline each review looks things up in.
  const contextEntry = (id: string) => cfg.contextSets.find((c) => c.id === id);
  const failed = (err: unknown) => ({ error: err instanceof Error ? err.message.split('\n')[0] : String(err) });

  app.get('/api/context', async () => ({ sets: cfg.contextSets.map((c) => ({ id: c.id, repo: c.repo, status: deps.context.status(c.id) })) }));

  // Builds the baseline now: fetches the context repositories and re-reads what changed.
  app.post<{ Params: { id: string } }>('/api/context/:id/baseline', async (req, reply) => {
    const entry = contextEntry(req.params.id);
    if (!entry) return reply.code(404).send({ error: 'Save your settings first, then build the baseline' });
    try {
      return { status: await deps.context.refresh(entry, deps.cache, { force: true }) };
    } catch (err) {
      return reply.code(500).send(failed(err));
    }
  });

  app.post<{ Params: { id: string }; Body: { files?: unknown; replace?: unknown } }>('/api/context/:id/upload', { bodyLimit: UPLOAD_BYTES + 4 * 1024 * 1024 }, async (req, reply) => {
    if (!contextEntry(req.params.id)) return reply.code(404).send({ error: 'Save your settings first, then upload' });
    const raw = Array.isArray(req.body?.files) ? req.body.files : [];
    const files = raw.filter((f): f is { path: string; text: string } => typeof f?.path === 'string' && typeof f?.text === 'string' && UPLOADABLE.test(f.path) && !f.path.split(/[\\/]/).includes('..'));
    if (!files.length) return reply.code(400).send({ error: 'No markdown or text files in that upload (.md, .mdx, .markdown, .txt)' });
    if (files.length > UPLOAD_FILES) return reply.code(400).send({ error: `That is ${files.length} files; the most at once is ${UPLOAD_FILES}` });
    if (files.reduce((n, f) => n + f.text.length, 0) > UPLOAD_BYTES) return reply.code(400).send({ error: 'That upload is over 20 MB' });
    try {
      return { status: await deps.context.upload(req.params.id, files, req.body?.replace === true), skipped: raw.length - files.length };
    } catch (err) {
      return reply.code(500).send(failed(err));
    }
  });

  app.post<{ Params: { id: string } }>('/api/context/:id/uploads/clear', async (req, reply) => {
    if (!contextEntry(req.params.id)) return reply.code(404).send({ error: 'Unknown context' });
    return { status: await deps.context.clearUploads(req.params.id) };
  });

  // What a review would be given for these words: a way to try the baseline out.
  app.get<{ Params: { id: string }; Querystring: { q?: string } }>('/api/context/:id/search', async (req, reply) => {
    if (!contextEntry(req.params.id)) return reply.code(404).send({ error: 'Unknown context' });
    const terms = queryTerms({ title: req.query.q ?? '', issues: [], files: [], addedLines: [] });
    return deps.context.retrieve(req.params.id, terms, cfg.limits.contextChars);
  });

  // Model usage at API prices. tz: the viewer's minutes east of UTC, so days are theirs.
  app.get<{ Querystring: { days?: string; tz?: string } }>('/api/usage', async (req, reply) => {
    const days = Number(req.query.days ?? 30);
    const tz = Number(req.query.tz ?? 0);
    if (![0, 7, 30, 90].includes(days) || !Number.isInteger(tz) || Math.abs(tz) > 14 * 60) return reply.code(400).send({ error: 'Send days (0, 7, 30 or 90) and tz in minutes' });
    return usageSummary(db, days, tz);
  });

  app.get<{ Params: { kind: string } }>('/api/leaderboard/:kind', async (req, reply) => {
    const kind = req.params.kind as LeaderboardKind;
    if (!['models', 'repos', 'authors'].includes(kind)) return reply.code(404).send({ error: 'unknown leaderboard' });
    return leaderboard(db, kind);
  });

  // Live updates: job changes as they happen, overview at most a few times a second.
  app.get('/api/stream', (req, reply) => {
    const headers = { 'content-type': 'text/event-stream', 'cache-control': viewer ? viewerCacheControl : 'no-cache' };
    if (viewer && req.method === 'HEAD') return reply.headers(headers).send();
    reply.raw.writeHead(200, { ...headers, connection: 'keep-alive' });
    const send = (msg: StreamMessage) => reply.raw.write(`data: ${JSON.stringify(msg)}\n\n`);
    let pending: NodeJS.Timeout | null = null;
    const onJob = (msg: StreamMessage) => {
      send(msg);
      if (msg.type === 'job') onOverview(); // a model's steps or a PR's status don't change the overview
    };
    const onOverview = () => {
      if (pending) return;
      pending = setTimeout(() => {
        pending = null;
        send({ type: 'overview', overview: dashboardOverview() });
      }, 300);
    };
    bus.on('message', onJob);
    bus.on('overview', onOverview);
    const heartbeat = setInterval(() => reply.raw.write(': ping\n\n'), 25_000);
    send({ type: 'overview', overview: dashboardOverview() });
    const connection = viewer ? reply.raw : req.raw;
    connection.on('close', () => {
      bus.off('message', onJob);
      bus.off('overview', onOverview);
      clearInterval(heartbeat);
      if (pending) clearTimeout(pending);
    });
  });

  if (fs.existsSync(webDist)) {
    const assets = path.join(webDist, 'assets') + path.sep;
    await app.register(fastifyStatic, {
      root: webDist,
      preCompressed: true,
      setHeaders(reply, filename) {
        reply.header('cache-control', filename.startsWith(assets) ? 'public, max-age=31536000, immutable' : 'no-cache');
      },
    });
    app.setNotFoundHandler((req, reply) => {
      if (req.url.startsWith('/api/')) return reply.code(404).send({ error: 'not found' });
      return reply.header('cache-control', 'no-cache').sendFile('index.html');
    });
  } else {
    app.get('/', async (_req, reply) => reply.type('text/plain').send('Dashboard not built yet. Run `npm run build`, then restart.'));
  }

  return app;
}

export async function startServer(deps: Deps, webDist = WEB_DIST, options?: ServerOptions) {
  const app = await createServer(deps, webDist, options);
  // Loopback only, as the dashboard controls what gets posted to GitHub as you. In Docker it
  // listens on all of the container's interfaces and the port is published on the host's
  // loopback only.
  await app.listen({ host: deps.host, port: deps.port });
  return app;
}
