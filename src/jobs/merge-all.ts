// "Merge approved PRs": merges any open PR in a repo, whoever reviewed it, once more than
// half of its reviewers approved and nobody's latest review asks for changes. By default, a
// branch behind its base is updated first, then merged on a later check once GitHub allows it.
//
// It never writes anything on the PR itself: no comments, reviews, labels or review requests.
// The only GitHub writes are "update branch" and the merge. What it did is recorded here.
//
// A PR is read again when GitHub's open-PR list (which the poller fetches anyway) shows it
// changed. Approved PRs waiting on GitHub (checks running, branch just updated) are read
// every couple of minutes, since checks finishing don't change the PR.

import { bus } from '../bus.ts';
import { nowIso, type Db } from '../db.ts';
import { errorText, httpStatus, rateLimited, splitRepo, type GitHub } from '../github/client.ts';
import type { OpenPr } from '../github/watch.ts';
import type { RepoSettings, SettingsStore } from '../settings.ts';
import type { MergeAllPage, MergeAllRow, MergeStatus } from '../types.ts';
import { branchExcluded } from './prs.ts';

export interface MergeAllRecord {
  repo: string;
  number: number;
  title: string;
  url: string;
  author: string;
  state: 'open' | 'closed' | 'merged';
  draft: number;
  head_sha: string;
  head_ref: string | null;
  base_ref: string;
  mergeable_state: string | null;
  approvals: string; // JSON string[]
  objections: string; // JSON string[]
  pending: string; // JSON string[]: requested users who haven't reviewed, and "team:<slug>"
  approved_at: string | null; // the latest counted approval
  gh_updated_at: string | null;
  checked_at: string;
  hold: number;
  note: string | null;
  failed_sha: string | null;
  failed_at: string | null;
  updated_from_sha: string | null;
  merged_at: string | null;
  merged_by: string | null;
  merged_by_app: number;
}

type Fetched = Omit<MergeAllRecord, 'hold' | 'note' | 'failed_sha' | 'failed_at' | 'updated_from_sha' | 'merged_by_app'>;

// GitHub requests are spent on at most this many PRs per check (two requests each).
const MAX_FETCH = 5;
// Updates and merges per check.
const MAX_ACT = 5;
const WAITING_EVERY_MS = 2 * 60_000;
const RETRY_FAILED_MS = 30 * 60_000;
// After reading a PR failed (no access, deleted), wait this long before trying again.
const FETCH_FAILED_MS = 10 * 60_000;
// Merged PRs stay on the page this long.
const SHOW_MERGED_DAYS = 30;

const list = (json: string): string[] => {
  try {
    const v = JSON.parse(json);
    return Array.isArray(v) ? v : [];
  } catch {
    return [];
  }
};
const people = (logins: string[]) => logins.map((l) => `@${l}`).join(', ');

export interface ReviewLike {
  user?: { login: string } | null;
  state: string;
  submitted_at?: string | null;
}

export interface ApprovalSummary {
  approvals: string[];
  objections: string[];
  pending: string[];
  approved: boolean;
  approvedAt: string | null;
}

// The rule: reviewers are everyone still requested (each team counts once) plus everyone
// whose latest approve / request-changes review stands. The author never counts. Approved
// when at least one approved, more than half approved, and nobody asks for changes.
export function isApproved(approvals: number, objections: number, pending: number): boolean {
  return approvals >= 1 && objections === 0 && approvals * 2 > approvals + objections + pending;
}

// `reviews` oldest first, as GitHub lists them.
export function approvalSummary(reviews: ReviewLike[], requestedUsers: string[], requestedTeams: string[], author: string): ApprovalSummary {
  const by = author.toLowerCase();
  const latest = new Map<string, { login: string; state: string; at: string | null }>();
  for (const r of reviews) {
    const login = r.user?.login;
    if (!login || login.toLowerCase() === by) continue;
    const key = login.toLowerCase();
    if (r.state === 'APPROVED' || r.state === 'CHANGES_REQUESTED') latest.set(key, { login, state: r.state, at: r.submitted_at ?? null });
    else if (r.state === 'DISMISSED') latest.delete(key);
  }
  // Asked to review again: their earlier approval no longer counts until they review again.
  const requested = new Map(requestedUsers.filter((u) => u.toLowerCase() !== by).map((u) => [u.toLowerCase(), u]));
  const approvals: string[] = [];
  const objections: string[] = [];
  const pending: string[] = [];
  let approvedAt: string | null = null;
  for (const [key, r] of latest) {
    if (r.state === 'CHANGES_REQUESTED') objections.push(r.login);
    else if (!requested.has(key)) {
      approvals.push(r.login);
      if (r.at && (!approvedAt || Date.parse(r.at) > Date.parse(approvedAt))) approvedAt = r.at;
    }
  }
  for (const [key, login] of requested) if (latest.get(key)?.state !== 'CHANGES_REQUESTED') pending.push(login);
  for (const team of requestedTeams) pending.push(`team:${team}`);
  return { approvals, objections, pending, approved: isApproved(approvals.length, objections.length, pending.length), approvedAt };
}

export interface MergeAllPlan {
  status: MergeStatus;
  note: string;
  // When a wait ends: merging after the approval, or retrying after a failure.
  at: string | null;
  go: boolean;
  action: 'merge' | 'update' | null;
}

function noUpdateBranch(r: MergeAllRecord, patterns: string[]): string | null {
  if (branchExcluded(r.base_ref, patterns)) return r.base_ref;
  if (r.head_ref && branchExcluded(r.head_ref, patterns)) return r.head_ref;
  return null;
}

// What the merger does with this PR right now. Pure, so the page can show it and tests can
// check it; the PR is read fresh from GitHub before anything is done.
export function mergeAllPlan(r: MergeAllRecord, s: Pick<RepoSettings, 'dryRun' | 'mergeAll'>, now = Date.now()): MergeAllPlan {
  const plan = (status: MergeStatus, note: string, at: string | null = null, action: MergeAllPlan['action'] = null): MergeAllPlan => ({ status, note, at, go: action !== null, action });
  if (r.state === 'merged') return plan('merged', r.merged_by_app ? r.note ?? 'Merged by auto-merge' : r.merged_by ? `Merged by @${r.merged_by}` : 'Merged');
  if (r.state === 'closed') return plan('none', 'Closed without merging');
  if (!s.mergeAll.enabled) return plan('off', '');
  if (s.dryRun) return plan('off', 'Not during a dry run');
  if (branchExcluded(r.base_ref, s.mergeAll.excludeBranches)) return plan('off', `Off for PRs into ${r.base_ref}`);
  if (r.hold) return plan('held', 'Held from the dashboard');
  if (r.draft) return plan('none', 'The PR is a draft');
  const approvals = list(r.approvals);
  const objections = list(r.objections);
  const pending = list(r.pending);
  if (objections.length) return plan('blocked', `${people(objections)} requested changes`);
  if (!isApproved(approvals.length, objections.length, pending.length)) {
    const total = approvals.length + pending.length;
    return plan('none', approvals.length ? `${approvals.length} of ${total} approved` : 'No approvals yet');
  }
  if (r.mergeable_state === 'dirty') return plan('blocked', 'Has merge conflicts');
  if (r.failed_sha === r.head_sha && r.failed_at) {
    const retry = Date.parse(r.failed_at) + RETRY_FAILED_MS;
    if (now < retry) return plan('failed', r.note ?? 'Merge failed', new Date(retry).toISOString());
  }
  const due = Date.parse(r.approved_at ?? '') + s.mergeAll.delayMin * 60_000;
  if (Number.isFinite(due) && now < due) return plan('waiting', 'Merges after the wait', new Date(due).toISOString());
  switch (r.mergeable_state) {
    case 'behind': {
      const branch = noUpdateBranch(r, s.mergeAll.noUpdateBranches);
      if (branch) return plan('waiting', `Behind ${r.base_ref}; not updated automatically for PRs into or from ${branch}`);
      if (r.updated_from_sha === r.head_sha) return plan('waiting', 'Branch updated, waiting for GitHub');
      return plan('waiting', 'Updating the branch', null, 'update');
    }
    case 'draft': return plan('none', 'The PR is a draft');
    case 'blocked': return plan('waiting', 'Waiting for required checks or reviews');
    case 'unstable':
      if (!s.mergeAll.ignoreFailingChecks) return plan('waiting', 'Some checks are failing or still running');
      break;
    case 'clean':
    case 'has_hooks': break;
    default: return plan('waiting', 'Waiting for GitHub to say it can merge');
  }
  return plan('waiting', 'Merging', null, 'merge');
}

// The PR and its reviewers as GitHub has them now.
export async function fetchMergeAllPr(gh: GitHub, repo: string, number: number): Promise<Fetched> {
  const { data: p } = await gh.octokit.rest.pulls.get({ ...splitRepo(repo), pull_number: number });
  const reviews = await gh.octokit.paginate(gh.octokit.rest.pulls.listReviews, { ...splitRepo(repo), pull_number: number, per_page: 100 });
  const author = p.user?.login ?? 'unknown';
  const summary = approvalSummary(
    reviews as ReviewLike[],
    (p.requested_reviewers ?? []).map((u) => u.login),
    (p.requested_teams ?? []).map((t) => t.slug),
    author,
  );
  return {
    repo: p.base.repo.full_name,
    number,
    title: p.title,
    url: p.html_url,
    author,
    state: p.merged ? 'merged' : p.state === 'closed' ? 'closed' : 'open',
    draft: p.draft ? 1 : 0,
    head_sha: p.head.sha,
    head_ref: p.head.ref,
    base_ref: p.base.ref,
    mergeable_state: p.mergeable_state ?? null,
    approvals: JSON.stringify(summary.approvals),
    objections: JSON.stringify(summary.objections),
    pending: JSON.stringify(summary.pending),
    approved_at: summary.approvedAt,
    gh_updated_at: p.updated_at,
    checked_at: nowIso(),
    merged_at: p.merged_at ?? null,
    merged_by: p.merged_by?.login ?? null,
  };
}

// How many commits the PR's head is missing from its base branch. 0 when GitHub can't say.
async function behindBy(gh: GitHub, repo: string, base: string, head: string): Promise<number> {
  try {
    const { data } = await gh.octokit.rest.repos.compareCommitsWithBasehead({ ...splitRepo(repo), basehead: `${base}...${head}`, per_page: 1 });
    return data.behind_by ?? 0;
  } catch (err) {
    if (rateLimited(err)) throw err;
    return 0;
  }
}

// Why GitHub refused, in words.
function refusal(err: unknown): string {
  const status = httpStatus(err);
  const message = (err as { response?: { data?: { message?: string } } }).response?.data?.message ?? errorText(err);
  if (status === 403 || status === 404) return "the GitHub login can't do that here (it needs write access; for a fine-grained token, Contents: write)";
  if (status === 409) return 'the PR got new commits just now';
  return message.replace(/\.$/, '');
}

export class MergeAll {
  private readonly gh: GitHub;
  private readonly cfg: SettingsStore;
  private readonly db: Db;
  private readonly failedAt = new Map<string, number>();

  constructor(gh: GitHub, cfg: SettingsStore, db: Db) {
    this.gh = gh;
    this.cfg = cfg;
    this.db = db;
  }

  record(repo: string, number: number): MergeAllRecord | undefined {
    return this.db.get<MergeAllRecord>('SELECT * FROM merge_all_prs WHERE repo = ? AND number = ?', repo, number);
  }

  private plan(r: MergeAllRecord, now = Date.now()) {
    return mergeAllPlan(r, this.cfg.forRepo(r.repo), now);
  }

  // `open`: each repo checked successfully just now (lower-case name) and its open PRs.
  async refresh(open: Map<string, OpenPr[]>): Promise<void> {
    let changed = false;
    const now = Date.now();
    const active = new Set<string>();
    const due: { repo: string; number: number }[] = [];
    const waiting: { repo: string; number: number }[] = [];
    const recentlyFailed = (repo: string, number: number) => now - (this.failedAt.get(`${repo}#${number}`.toLowerCase()) ?? 0) < FETCH_FAILED_MS;

    for (const [key, prs] of open) {
      const s = this.cfg.forRepo(key);
      if (!s.mergeAll.enabled) continue;
      active.add(key);
      const listed = new Set<number>();
      for (const pr of prs) {
        listed.add(pr.number);
        if (pr.draft || branchExcluded(pr.baseRef, s.mergeAll.excludeBranches) || recentlyFailed(pr.repo, pr.number)) continue;
        const row = this.record(pr.repo, pr.number);
        if (!row || row.state !== 'open' || row.gh_updated_at !== pr.updatedAt || row.head_sha !== pr.headSha) {
          due.push(pr);
        } else {
          // Waiting on GitHub, not on the clock: read again now and then to see checks finish.
          const p = this.plan(row, now);
          if (p.status === 'waiting' && !p.at && !p.go && now - Date.parse(row.checked_at) >= WAITING_EVERY_MS) waiting.push(pr);
        }
      }
      // Stored as open but gone from the list: merged or closed. Read once to record which.
      for (const row of this.db.all<MergeAllRecord>(`SELECT * FROM merge_all_prs WHERE repo = ? AND state = 'open'`, key)) {
        if (!listed.has(row.number) && !recentlyFailed(row.repo, row.number)) due.push(row);
      }
    }

    try {
      for (const t of [...due, ...waiting].slice(0, MAX_FETCH)) {
        try {
          if (this.save(await fetchMergeAllPr(this.gh, t.repo, t.number))) changed = true;
        } catch (err) {
          if (rateLimited(err)) throw err;
          this.failedAt.set(`${t.repo}#${t.number}`.toLowerCase(), Date.now());
          console.error(`[merge-all] ${t.repo}#${t.number}: ${errorText(err)}`);
        }
      }

      let acted = 0;
      for (const row of this.db.all<MergeAllRecord>(`SELECT * FROM merge_all_prs WHERE state = 'open' ORDER BY approved_at`)) {
        if (acted >= MAX_ACT) break;
        if (!active.has(row.repo.toLowerCase()) || !this.plan(row).go) continue;
        acted++;
        try {
          if (await this.act(row)) changed = true;
        } catch (err) {
          if (rateLimited(err)) throw err;
          this.failedAt.set(`${row.repo}#${row.number}`.toLowerCase(), Date.now());
          console.error(`[merge-all] ${row.repo}#${row.number}: ${errorText(err)}`);
        }
      }
    } finally {
      if (changed) bus.prsChanged();
    }
  }

  private save(r: Fetched): boolean {
    const cols = Object.keys(r) as (keyof Fetched)[];
    const updatedCols = cols.filter((c) => c !== 'repo' && c !== 'number');
    const previous = this.record(r.repo, r.number);
    this.db.run(
      `INSERT INTO merge_all_prs (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})
       ON CONFLICT (repo, number) DO UPDATE SET ${updatedCols.map((c) => `${c} = excluded.${c}`).join(', ')}`,
      ...cols.map((c) => r[c]),
    );
    return !previous || updatedCols.some((c) => c !== 'checked_at' && previous[c] !== r[c]);
  }

  private fail(row: MergeAllRecord, note: string) {
    this.db.run(`UPDATE merge_all_prs SET note = ?, failed_sha = ?, failed_at = ? WHERE repo = ? AND number = ?`, note, row.head_sha, nowIso(), row.repo, row.number);
    console.log(`[merge-all] ${row.repo}#${row.number}: ${note}`);
  }

  // Reads the PR fresh, checks again, then updates its branch or merges the commit it checked.
  private async act(stale: MergeAllRecord): Promise<boolean> {
    this.save(await fetchMergeAllPr(this.gh, stale.repo, stale.number));
    const row = this.record(stale.repo, stale.number)!;
    const plan = this.plan(row);
    if (!plan.go) return true;
    const { owner, repo } = splitRepo(row.repo);

    // GitHub says "behind" only when the repo requires up-to-date branches; ask directly.
    let action = plan.action;
    const { noUpdateBranches } = this.cfg.forRepo(row.repo).mergeAll;
    if (action === 'merge' && !noUpdateBranch(row, noUpdateBranches) && (await behindBy(this.gh, row.repo, row.base_ref, row.head_sha)) > 0) {
      if (row.updated_from_sha === row.head_sha) return true; // already asked GitHub to update it
      action = 'update';
    }

    if (action === 'update') {
      try {
        await this.gh.octokit.rest.pulls.updateBranch({ owner, repo, pull_number: row.number, expected_head_sha: row.head_sha });
      } catch (err) {
        if (rateLimited(err)) throw err;
        this.fail(row, `Couldn't update the branch: ${refusal(err)}`);
        return true;
      }
      const note = `Updated the branch from ${row.base_ref}`;
      this.db.run(
        `UPDATE merge_all_prs SET updated_from_sha = ?, note = ?, failed_sha = NULL, failed_at = NULL WHERE repo = ? AND number = ?`,
        row.head_sha, note, row.repo, row.number,
      );
      console.log(`[merge-all] ${row.repo}#${row.number}: ${note}`);
      return true;
    }

    const method = this.cfg.forRepo(row.repo).mergeAll.method;
    try {
      await this.gh.octokit.rest.pulls.merge({ owner, repo, pull_number: row.number, sha: row.head_sha, merge_method: method });
    } catch (err) {
      if (rateLimited(err)) throw err;
      this.fail(row, `Merge failed: ${refusal(err)}`);
      return true;
    }
    const note = `Merged by auto-merge (${method}${row.mergeable_state === 'unstable' ? ', checks failing' : ''})`;
    this.db.run(
      `UPDATE merge_all_prs SET state = 'merged', merged_at = ?, merged_by = ?, merged_by_app = 1, note = ?, failed_sha = NULL, failed_at = NULL
       WHERE repo = ? AND number = ?`,
      nowIso(), this.gh.me, note, row.repo, row.number,
    );
    console.log(`[merge-all] ${row.repo}#${row.number}: ${note} into ${row.base_ref}`);
    return true;
  }

  // Hold stops the merger for this PR until you resume it. Resuming also retries a failure.
  setHold(repo: string, number: number, hold: boolean): boolean {
    const res = this.db.run(
      `UPDATE merge_all_prs SET hold = ?, failed_sha = CASE WHEN ? THEN failed_sha END, failed_at = CASE WHEN ? THEN failed_at END
       WHERE repo = ? AND number = ?`,
      hold ? 1 : 0, hold ? 1 : 0, hold ? 1 : 0, repo, number,
    );
    if (!res.changes) return false;
    bus.prsChanged();
    return true;
  }

  // Open PRs in repos where it is on, and what it merged lately.
  page(): MergeAllPage {
    const since = new Date(Date.now() - SHOW_MERGED_DAYS * 86400_000).toISOString();
    const rows = this.db.all<MergeAllRecord>(
      `SELECT * FROM merge_all_prs WHERE state = 'open' OR (merged_by_app = 1 AND merged_at >= ?)
       ORDER BY state = 'open' DESC, COALESCE(merged_at, gh_updated_at) DESC LIMIT 1000`,
      since,
    );
    const prs: MergeAllRow[] = rows
      .filter((r) => r.state !== 'open' || this.cfg.forRepo(r.repo).mergeAll.enabled)
      .map((r) => {
        const plan = this.plan(r);
        const approvals = list(r.approvals);
        const objections = list(r.objections);
        const pending = list(r.pending);
        return {
          repo: r.repo,
          number: r.number,
          title: r.title,
          url: r.url,
          author: r.author,
          baseRef: r.base_ref,
          draft: r.draft === 1,
          state: r.state,
          approved: isApproved(approvals.length, objections.length, pending.length),
          approvals,
          objections,
          pending,
          mergeable: r.mergeable_state,
          merge: { status: plan.status, note: plan.note, at: plan.at },
          hold: r.hold === 1,
          mergedAt: r.merged_at,
          mergedBy: r.merged_by,
          mergedByApp: r.merged_by_app === 1,
          checkedAt: r.checked_at,
        };
      });
    const repos = this.cfg.repos.map((r) => ({
      repo: r.repo,
      enabled: r.mergeAll.enabled,
      watched: r.enabled,
      dryRun: r.dryRun,
      excludeBranches: r.mergeAll.excludeBranches,
      delayMin: r.mergeAll.delayMin,
    }));
    return { repos, prs };
  }
}
