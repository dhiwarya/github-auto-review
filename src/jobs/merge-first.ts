import { bus } from '../bus.ts';
import { nowIso, type Db } from '../db.ts';
import { errorText, httpStatus, rateLimited, splitRepo, type GitHub } from '../github/client.ts';
import { getPr } from '../github/prs.ts';
import type { OpenPr } from '../github/watch.ts';
import type { SettingsStore } from '../settings.ts';
import { ordinal } from '../types.ts';

const ACTIVE = 'ended_at IS NULL AND expires_at > ?';
const STATUS_LIMIT = 20;
const DESCRIPTION_LIMIT = 140;
const STATUS_RETRY_MS = 30 * 60_000;
const STATUS_ERROR = "The GitHub login can't set commit statuses here (a fine-grained token needs Commit statuses: Read and write)";

export interface MergeFirstRow {
  id: number;
  repo: string;
  base_ref: string;
  number: number;
  title: string | null;
  requested_by: string;
  requested_at: string;
  expires_at: string;
  ended_at: string | null;
  ended_reason: string | null;
  position: number;
}

type Branch = { repo: string; base_ref: string };
type BranchOrder = { order_changed_by: string | null; order_changed_at: string | null };
type Queue = Branch & BranchOrder & { items: MergeFirstRow[] };
export type MergeQueueEntry = Pick<MergeFirstRow, 'number' | 'expires_at'>;

function waitingNote(queue: readonly MergeQueueEntry[], base: string, shown = 3): string {
  const numbers = queue.slice(0, shown).map((p) => `#${p.number}`).join(', ');
  const more = queue.length > shown ? ` and ${queue.length - shown} more` : '';
  return `Waiting for ${numbers}${more} to merge first into ${base}`;
}

export function mergeQueueHold(queue: readonly MergeQueueEntry[], number: number, base: string) {
  const index = queue.findIndex((p) => p.number === number);
  if (!queue.length || index === 0) return null;
  const ahead = index === -1 ? queue : queue.slice(0, index);
  const position = index === -1 ? '' : ` (${ordinal(index + 1)} in line)`;
  const at = ahead.reduce((earliest, p) => p.expires_at < earliest ? p.expires_at : earliest, ahead[0].expires_at);
  return { note: waitingNote(ahead, base) + position, at };
}

function statusWaitingNote(queue: readonly MergeQueueEntry[], base: string): string {
  for (let shown = Math.min(DESCRIPTION_LIMIT, queue.length); shown > 1; shown--) {
    const note = waitingNote(queue, base, shown);
    if ([...note].length <= DESCRIPTION_LIMIT) return note;
  }
  return waitingNote(queue, base, 1);
}

export class MergeFirstError extends Error {
  readonly statusCode: 400 | 403 | 404 | 409;

  constructor(statusCode: MergeFirstError['statusCode'], message: string) {
    super(message);
    this.statusCode = statusCode;
  }
}

type StatusPr = Pick<OpenPr, 'number' | 'baseRef' | 'headSha'>;
type OrderStatus = Branch & { number: number; head_sha: string };
type StatusState = 'pending' | 'success';

const branchKey = (branch: Branch) => `${branch.repo}#${branch.base_ref}`;

export class MergeFirst {
  private readonly gh: GitHub;
  private readonly cfg: SettingsStore;
  private readonly db: Db;
  private readonly targetUrl?: string;
  private readonly statusDeniedUntil = new Map<string, number>();
  private statusWork = Promise.resolve();

  constructor(gh: GitHub, cfg: SettingsStore, db: Db, viewerHost?: string) {
    this.gh = gh;
    this.cfg = cfg;
    this.db = db;
    if (viewerHost) this.targetUrl = `https://${viewerHost}/#/merge`;
  }

  get statusError(): string | null {
    return this.statusDeniedUntil.size ? STATUS_ERROR : null;
  }

  active(repo: string, base: string, now = nowIso()): MergeFirstRow[] {
    return this.db.all<MergeFirstRow>(
      `SELECT * FROM merge_first WHERE repo = ? AND base_ref = ? AND ${ACTIVE} ORDER BY position, id`,
      repo.toLowerCase(), base, now,
    );
  }

  queues(): Queue[] {
    const rows = this.db.all<MergeFirstRow & BranchOrder>(
      `SELECT f.*, o.order_changed_by, o.order_changed_at FROM merge_first f
       LEFT JOIN merge_queue_order o ON o.repo = f.repo AND o.base_ref = f.base_ref
       WHERE ${ACTIVE} ORDER BY f.repo, f.base_ref, f.position, f.id`,
      nowIso(),
    );
    const result = new Map<string, Queue>();
    for (const { order_changed_by, order_changed_at, ...row } of rows) {
      const key = branchKey(row);
      const queue = result.get(key) ?? { repo: row.repo, base_ref: row.base_ref, order_changed_by, order_changed_at, items: [] };
      queue.items.push({ ...row, position: queue.items.length + 1 });
      result.set(key, queue);
    }
    return [...result.values()];
  }

  async openPr(repo: string, number: number) {
    this.requireRepo(repo);
    const pr = await getPr(this.gh, repo, number).catch((err: unknown) => {
      if (httpStatus(err) === 404) throw new MergeFirstError(404, 'PR not found');
      throw err;
    });
    if (pr.state !== 'open') throw new MergeFirstError(404, 'That PR is not open');
    this.requireRepo(pr.repo);
    this.requireQueueBranch(pr.baseRef);
    return pr;
  }

  private requireRepo(repo: string) {
    if (!this.cfg.isRepoAllowed(repo)) throw new MergeFirstError(404, `${repo} isn't switched on in Settings`);
  }

  private requireQueueBranch(base: string) {
    const { mergeQueueBranches } = this.cfg.schedule;
    if (!mergeQueueBranches.includes(base)) {
      const names = new Intl.ListFormat('en', { type: 'disjunction' }).format(mergeQueueBranches);
      throw new MergeFirstError(400, `Only PRs into ${names} can be queued`);
    }
  }

  async request({ repo, number, by }: { repo: string; number: number; by: string }): Promise<MergeFirstRow> {
    const pr = await this.openPr(repo, number);
    repo = pr.repo.toLowerCase();
    const first = this.transaction(() => {
      this.requireRepo(repo);
      this.requireQueueBranch(pr.baseRef);
      const now = Date.now();
      const requestedAt = new Date(now).toISOString();
      const queue = this.active(repo, pr.baseRef, requestedAt);
      if (queue.some((p) => p.number === number)) throw new MergeFirstError(409, `#${number} is already in the merge queue for ${pr.baseRef}`);
      this.setPositions(queue);
      const expiresAt = new Date(now + this.cfg.schedule.mergeFirstHours * 3600_000).toISOString();
      const result = this.db.run(
        `INSERT INTO merge_first (repo, base_ref, number, title, requested_by, requested_at, expires_at, position)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        repo, pr.baseRef, number, pr.title, by, requestedAt, expiresAt, queue.length + 1,
      );
      this.db.run(`UPDATE jobs SET first = 1 WHERE repo = ? COLLATE NOCASE AND pr_number = ? AND state IN ('queued', 'waiting')`, repo, number);
      return this.db.get<MergeFirstRow>('SELECT * FROM merge_first WHERE id = ?', result.lastInsertRowid)!;
    });
    console.log(`[merge-first] ${by} added ${repo}#${number} to the queue for ${pr.baseRef}`);
    await this.syncBranch(first, pr);
    return first;
  }

  async cancel({ repo, number, by, admin, base }: { repo: string; number: number; by: string; admin: boolean; base?: string }): Promise<void> {
    const first = this.transaction(() => {
      const now = nowIso();
      const item = this.db.get<MergeFirstRow>(
        `SELECT * FROM merge_first WHERE repo = ? AND number = ? AND (? IS NULL OR base_ref = ?) AND ${ACTIVE} ORDER BY id DESC LIMIT 1`,
        repo.toLowerCase(), number, base ?? null, base ?? null, now,
      );
      if (!item) throw new MergeFirstError(404, 'No active merge-first request for that PR');
      if (!admin && item.requested_by !== by) throw new MergeFirstError(403, `Only ${item.requested_by} or the dashboard owner can cancel this`);
      this.end(item, now, `cancelled by ${by}`);
      this.setPositions(this.active(item.repo, item.base_ref, now));
      return item;
    });
    await this.syncBranch(first);
  }

  async reorder({ repo, base, numbers, by }: { repo: string; base: string; numbers: number[]; by: string }): Promise<void> {
    repo = repo.toLowerCase();
    this.transaction(() => {
      const now = nowIso();
      const queue = this.active(repo, base, now);
      const byNumber = new Map(queue.map((p) => [p.number, p]));
      if (!queue.length || numbers.length !== queue.length || new Set(numbers).size !== queue.length || !numbers.every((n) => byNumber.has(n))) {
        throw new MergeFirstError(409, 'The merge queue changed. Reload and try again.');
      }
      this.setPositions(numbers.map((n) => byNumber.get(n)!));
      this.db.run(
        `INSERT INTO merge_queue_order (repo, base_ref, order_changed_by, order_changed_at) VALUES (?, ?, ?, ?)
         ON CONFLICT (repo, base_ref) DO UPDATE SET order_changed_by = excluded.order_changed_by, order_changed_at = excluded.order_changed_at`,
        repo, base, by, now,
      );
    });
    console.log(`[merge-first] ${by} reordered ${repo} ${base}: ${numbers.map((n) => `#${n}`).join(', ')}`);
    await this.syncBranch({ repo, base_ref: base });
  }

  async refresh(openByRepo: Map<string, OpenPr[]>, checkedSince = nowIso()): Promise<void> {
    const now = nowIso();
    const ended = this.transaction(() => {
      const changed = new Map<string, Branch>();
      for (const item of this.db.all<MergeFirstRow>('SELECT * FROM merge_first WHERE ended_at IS NULL')) {
        const open = openByRepo.get(item.repo);
        // Only a successful poll whose snapshot includes the request can tell us the PR left.
        if (item.expires_at <= now) {
          this.end(item, now, 'expired');
        } else if (open && item.requested_at <= checkedSince && !open.some((pr) => pr.number === item.number)) {
          this.end(item, now, 'merged or closed');
        } else {
          continue;
        }
        changed.set(branchKey(item), item);
      }
      for (const branch of changed.values()) this.setPositions(this.active(branch.repo, branch.base_ref, now));
      return changed.size > 0;
    });
    if (ended) bus.prsChanged();
    await this.syncStatuses(async () => {
      let remaining = STATUS_LIMIT - await this.clear(STATUS_LIMIT);
      for (const queue of this.queues()) {
        if (!remaining) break;
        const open = openByRepo.get(queue.repo);
        if (!open || queue.items.some((item) => item.requested_at > checkedSince)) continue;
        remaining -= await this.apply(queue, queue.items, open, remaining);
      }
    });
  }

  private transaction<T>(work: () => T): T {
    this.db.sql.exec('BEGIN IMMEDIATE');
    try {
      const result = work();
      this.db.sql.exec('COMMIT');
      return result;
    } catch (err) {
      this.db.sql.exec('ROLLBACK');
      throw err;
    }
  }

  private setPositions(queue: MergeFirstRow[]) {
    queue.forEach((item, i) => {
      if (item.position !== i + 1) this.db.run('UPDATE merge_first SET position = ? WHERE id = ?', i + 1, item.id);
    });
  }

  private end(item: MergeFirstRow, now: string, reason: string) {
    this.db.run('UPDATE merge_first SET ended_at = ?, ended_reason = ? WHERE id = ?', now, reason, item.id);
    this.db.run(
      `UPDATE jobs SET first = 0 WHERE repo = ? COLLATE NOCASE AND pr_number = ? AND first = 1
        AND NOT EXISTS (SELECT 1 FROM merge_first WHERE repo = ? AND number = ? AND ${ACTIVE})`,
      item.repo, item.number, item.repo, item.number, now,
    );
  }

  // Serialize GitHub writes so an older status cannot finish after its replacement.
  private syncStatuses(work: () => Promise<void>): Promise<void> {
    const next = this.statusWork.then(work);
    this.statusWork = next.catch(() => {});
    return next;
  }

  private syncBranch(branch: Branch, fresh?: StatusPr): Promise<void> {
    bus.prsChanged();
    return this.syncStatuses(async () => {
      if (this.statusDenied(branch.repo)) return;
      if (!this.active(branch.repo, branch.base_ref).length) {
        await this.clear(STATUS_LIMIT, branch);
        return;
      }
      const open = await this.gh.octokit.paginate(this.gh.octokit.rest.pulls.list, {
        ...splitRepo(branch.repo), state: 'open', base: branch.base_ref, per_page: 100,
      }).catch((err: unknown) => {
        if (rateLimited(err)) throw err;
        console.error(`[merge-first] ${branch.repo}: ${errorText(err)}`);
        return [];
      });
      const prs = open.map((p) => ({ number: p.number, headSha: p.head.sha, baseRef: p.base.ref }));
      if (fresh && !prs.some((p) => p.number === fresh.number)) prs.push(fresh);
      const queue = this.active(branch.repo, branch.base_ref);
      if (queue.length) await this.apply(branch, queue, prs, STATUS_LIMIT);
    });
  }

  private statusDenied(repo: string): boolean {
    return (this.statusDeniedUntil.get(repo) ?? 0) > Date.now();
  }

  private async apply(branch: Branch, queue: MergeFirstRow[], prs: StatusPr[], limit: number): Promise<number> {
    const { repo, base_ref: base } = branch;
    const positions = new Map(queue.map((p, i) => [p.number, i + 1]));
    const targets = prs.filter((p) => p.baseRef === base);
    const unqueued = queue.length + 1;
    targets.sort((a, b) => (positions.get(a.number) ?? unqueued) - (positions.get(b.number) ?? unqueued));
    const head = queue[0].number;
    const waiting = statusWaitingNote(queue, base);
    const seen = new Set<string>();
    let attempted = 0;
    for (const pr of targets) {
      if (attempted >= limit || this.statusDenied(repo)) break;
      // A commit has one merge-order status. Prefer the earliest queued PR on a shared SHA.
      if (seen.has(pr.headSha)) continue;
      seen.add(pr.headSha);
      const position = positions.get(pr.number);
      const state = position === 1 ? 'success' : 'pending';
      const description = position === 1 ? `First in line for ${base}`
        : position ? `${ordinal(position)} in line for ${base}, after #${head}` : waiting;
      const status = { repo, base_ref: base, number: pr.number, head_sha: pr.headSha };
      const note = [...description].slice(0, DESCRIPTION_LIMIT).join('');
      const previous = this.db.get<{ base_ref: string; state: StatusState; description: string }>(
        'SELECT base_ref, state, description FROM merge_order_statuses WHERE repo = ? AND number = ? AND head_sha = ?',
        repo, pr.number, pr.headSha,
      );
      if (previous?.state === state && previous.description === note) {
        if (previous.base_ref !== base) {
          this.db.run('UPDATE merge_order_statuses SET base_ref = ? WHERE repo = ? AND number = ? AND head_sha = ?', base, repo, pr.number, pr.headSha);
        }
        continue;
      }
      attempted++;
      await this.write(status, state, note);
    }
    return attempted;
  }

  private async clear(limit: number, branch?: Branch): Promise<number> {
    const filter = branch ? 'AND s.repo = ? AND s.base_ref = ?' : '';
    const statuses = this.db.all<OrderStatus>(
      `SELECT s.repo, s.base_ref, MIN(s.number) AS number, s.head_sha FROM merge_order_statuses s
       WHERE s.state = 'pending' AND NOT EXISTS (
         SELECT 1 FROM merge_first f WHERE f.repo = s.repo AND f.base_ref = s.base_ref AND ${ACTIVE}
       ) ${filter} GROUP BY s.repo, s.base_ref, s.head_sha ORDER BY MIN(s.updated_at), s.number`,
      nowIso(), ...(branch ? [branch.repo, branch.base_ref] : []),
    );
    let attempted = 0;
    for (const status of statuses) {
      if (attempted >= limit) break;
      if (this.statusDenied(status.repo) || this.active(status.repo, status.base_ref).length) continue;
      attempted++;
      await this.write(status, 'success', 'No merge-order hold');
    }
    return attempted;
  }

  private async write(status: OrderStatus, state: StatusState, description: string) {
    try {
      await this.gh.octokit.rest.repos.createCommitStatus({
        ...splitRepo(status.repo),
        sha: status.head_sha,
        state,
        context: 'merge-order',
        description,
        ...(this.targetUrl ? { target_url: this.targetUrl } : {}),
      });
    } catch (err) {
      if (rateLimited(err)) throw err;
      const code = httpStatus(err);
      if (code === 403 || code === 404) {
        this.statusDeniedUntil.set(status.repo, Date.now() + STATUS_RETRY_MS);
        bus.prsChanged();
      }
      console.error(`[merge-first] ${status.repo}#${status.number}: ${errorText(err)}`);
      return;
    }
    if (this.statusDeniedUntil.delete(status.repo)) bus.prsChanged();
    const updatedAt = nowIso();
    this.db.run(
      `INSERT INTO merge_order_statuses (repo, number, head_sha, base_ref, state, description, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (repo, number, head_sha) DO UPDATE SET base_ref = excluded.base_ref,
       state = excluded.state, description = excluded.description, updated_at = excluded.updated_at`,
      status.repo, status.number, status.head_sha, status.base_ref, state, description, updatedAt,
    );
    this.db.run(
      `UPDATE merge_order_statuses SET state = ?, description = ?, updated_at = ?
       WHERE repo = ? AND base_ref = ? AND head_sha = ? AND (state != ? OR description != ?)`,
      state, description, updatedAt, status.repo, status.base_ref, status.head_sha, state, description,
    );
  }
}
