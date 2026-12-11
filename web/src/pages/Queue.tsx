import { useEffect, useState, type FormEvent } from 'react';
import { REVIEW_TYPES, type Job, type Overview, type PrRereviewResult, type PrRow, type RepoSummary, type ReviewType, type ViewerOverview } from '../../../src/types.ts';
import { postJson, useHistory, useJobs, useLiveReload, useStream, useTick } from '../api.ts';
import { entryFor } from '../repos.ts';
import { clockTime, Pager, Progress, scrollToSection, SeverityCounts, StateBadge, timeAgo } from '../ui.tsx';
import { AutoMerge, usePrs } from './Prs.tsx';
import { Segmented } from './SettingsControls.tsx';

const ACTIVE = new Set(['running', 'queued', 'waiting']);
const PAGE_SIZE = 25;
const TAB_KEY = 'queue-tab';
const APPROVED_SORT_KEY = 'approved-sort';
type QueueTab = 'approved' | 'history';
type ApprovedSort = 'newest' | 'oldest';

function savedTab(): QueueTab | null {
  try {
    const tab = localStorage.getItem(TAB_KEY);
    return tab === 'approved' || tab === 'history' ? tab : null;
  } catch {
    return null;
  }
}

function savedApprovedSort(): ApprovedSort {
  try {
    return localStorage.getItem(APPROVED_SORT_KEY) === 'newest' ? 'newest' : 'oldest';
  } catch {
    return 'oldest';
  }
}

function modeLabel(j: Job) {
  if (j.dry_run) return 'dry run';
  if (j.review_state === 'APPROVED') return 'approved';
  return j.mode === 'draft' ? 'draft' : 'published';
}

function ActiveCard({ job }: { job: Job }) {
  return (
    <a className="card active-card" href={`#/jobs/${job.id}`}>
      <div className="card-top">
        <StateBadge state={job.state} />
        <span className="repo">
          {job.repo}#{job.pr_number}
        </span>
        <span className="muted small push">@{job.author}</span>
      </div>
      <div className="card-title">{job.pr_title}</div>
      {job.state === 'running' && <Progress value={job.progress} />}
      <div className="small muted">
        {job.step ?? 'Waiting to start'}
        {job.next_attempt_at && job.state !== 'running' && ` · ${job.attempts ? 'next try' : 'starts'} ${clockTime(job.next_attempt_at)}`}
        {job.kind === 'recheck' ? ' · re-check, no new commits' : job.since_sha && ' · follow-up review'}
      </div>
    </a>
  );
}

const REVIEW_LABEL: Record<ReviewType, string> = { code: 'Code', security: 'Security', consistency: 'Consistency' };

// The repo in "https://github.com/owner/repo/pull/12" or "owner/repo#12", once enough is typed.
const repoIn = (pr: string) => /github\.com\/([\w.-]+\/[\w.-]+)/.exec(pr)?.[1] ?? /^\s*([\w.-]+\/[\w.-]+)#/.exec(pr)?.[1];

function ReviewNow({ repos }: { repos: RepoSummary[] }) {
  const [pr, setPr] = useState('');
  // null until you change a tick box: then it follows the repo's usual reviews.
  const [picked, setPicked] = useState<ReviewType[] | null>(null);
  const repo = repoIn(pr);
  const entry = repo ? entryFor(repos, repo) : undefined;
  const reviews = picked ?? entry?.reviews ?? REVIEW_TYPES;
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!pr.trim()) return;
    setBusy(true);
    setError(null);
    try {
      const job = await postJson<Job>('/api/jobs', picked ? { pr: pr.trim(), reviews: picked } : { pr: pr.trim() });
      setPr('');
      window.location.hash = `#/jobs/${job.id}`;
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };
  return (
    <form className="review-now" onSubmit={submit}>
      <label htmlFor="pr-input" className="small muted">
        Review a PR now, without waiting for a request
      </label>
      <div className="row">
        <input id="pr-input" value={pr} onChange={(e) => setPr(e.target.value)} placeholder="https://github.com/owner/repo/pull/123 or owner/repo#123" />
        <button className="btn" disabled={busy || !pr.trim() || !reviews.length}>
          {busy ? 'Adding…' : 'Review'}
        </button>
      </div>
      <div className="review-types small" role="group" aria-label="Reviews to run">
        {REVIEW_TYPES.map((r) => (
          <label key={r} className="check-inline">
            <input
              type="checkbox"
              checked={reviews.includes(r)}
              onChange={(e) => setPicked(REVIEW_TYPES.filter((t) => (t === r ? e.target.checked : reviews.includes(t))))}
            />
            {REVIEW_LABEL[r]}
          </label>
        ))}
        {!picked && <span className="muted">{entry?.profile === 'deadline' ? 'Deadline review' : entry ? `${entry.profile === 'strict' ? 'Strict' : 'Standard'} review with ${repo}'s usual reviews, unless you change them` : "the repo's usual reviews, unless you change them"}</span>}
      </div>
      {error && <div className="error small">{error}</div>}
    </form>
  );
}

// The API takes up to 50 PRs a request, so a bigger batch goes in several.
async function rereview(prs: PrRow[]) {
  const results: PrRereviewResult[] = [];
  for (let i = 0; i < prs.length; i += 50) {
    const chunk = prs.slice(i, i + 50).map(({ repo, number }) => ({ repo, number }));
    results.push(...(await postJson<{ results: PrRereviewResult[] }>('/api/prs/rereview', { prs: chunk })).results);
  }
  return { results };
}

function Rereview({ p, onChange, viewer }: { p: PrRow; onChange: () => Promise<void>; viewer: boolean }) {
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<Pick<PrRereviewResult, 'status' | 'jobId' | 'message'> | null>(null);
  const submit = async () => {
    setBusy(true);
    setResult(null);
    try {
      const { results } = await rereview([p]);
      setResult(results[0]);
    } catch (err) {
      setResult({ status: 'error', jobId: null, message: err instanceof Error ? err.message : String(err) });
    } finally {
      await onChange();
      setBusy(false);
    }
  };
  return (
    <div onClick={(e) => e.stopPropagation()}>
      {p.activeJobId !== null ? (
        <a className="small" href={`#/jobs/${p.activeJobId}`}>
          {result?.jobId === p.activeJobId ? result.message : 'Reviewing…'}
        </a>
      ) : !viewer && (
        <button type="button" className="btn btn-ghost btn-small nowrap" disabled={busy} onClick={submit}>
          {busy ? 'Queuing…' : 'Re-review'}
        </button>
      )}
      <div role="status" className={`small ${result?.status === 'error' ? 'error' : 'muted'}`}>
        {result && (result.jobId === null || result.jobId !== p.activeJobId) && (
          result.jobId === null ? result.message : <a href={`#/jobs/${result.jobId}`}>{result.message}</a>
        )}
      </div>
    </div>
  );
}

export function QueuePage({ overview, viewer }: { overview: Overview | ViewerOverview | null; viewer: boolean }) {
  useTick();
  const { jobs, loaded } = useJobs();
  const active = jobs
    .filter((j) => ACTIVE.has(j.state))
    .sort((a, b) => (a.state === 'running' ? -1 : b.state === 'running' ? 1 : a.id - b.id));
  const [page, setPage] = useState(1);
  const { data, error } = useHistory(page, PAGE_SIZE);
  const history = data?.jobs ?? [];
  const total = data?.total ?? 0;
  const { prs, loaded: prsLoaded, error: prsError, reload } = usePrs();
  const [approvedSort, setApprovedSort] = useState(savedApprovedSort);
  const approved = prs
    .filter((p) => p.state === 'open' && p.review === 'approved')
    .sort((a, b) => {
      if (a.approvedAt && b.approvedAt) {
        const byTime = Date.parse(a.approvedAt) - Date.parse(b.approvedAt);
        if (byTime) return approvedSort === 'newest' ? -byTime : byTime;
      } else if (a.approvedAt || b.approvedAt) {
        return a.approvedAt ? -1 : 1;
      }
      return a.repo.localeCompare(b.repo) || a.number - b.number;
    });
  const [approvedPage, setApprovedPage] = useState(1);
  const currentApprovedPage = Math.min(approvedPage, Math.max(1, Math.ceil(approved.length / PAGE_SIZE)));
  const shownApproved = approved.slice((currentApprovedPage - 1) * PAGE_SIZE, currentApprovedPage * PAGE_SIZE);
  const showRereview = !viewer || shownApproved.some((p) => p.reviewOutdated && p.activeJobId !== null);
  const outdated = approved.filter((p) => p.reviewOutdated && p.activeJobId === null);
  const [batchBusy, setBatchBusy] = useState(false);
  const [batchSummary, setBatchSummary] = useState('');
  const reloadActiveReviews = useLiveReload(reload, { minGapMs: 5000 });
  useStream((m) => {
    if (m.type !== 'job' || m.job.state === 'done') return;
    const { job } = m;
    const repo = job.repo.toLowerCase();
    const p = approved.find((p) => p.reviewOutdated && p.number === job.pr_number && p.repo.toLowerCase() === repo);
    if (p && (ACTIVE.has(job.state) ? job.id > (p.activeJobId ?? 0) : job.id === p.activeJobId)) reloadActiveReviews();
  });
  const rereviewAll = async () => {
    if (!window.confirm(`Re-review ${outdated.length} PRs whose approval is on an older commit? Each runs a follow-up check of the new commits.`)) return;
    setBatchBusy(true);
    setBatchSummary('');
    try {
      const { results } = await rereview(outdated);
      const counts = { queued: 0, already_queued: 0, already_reviewed: 0, not_outdated: 0, error: 0 };
      for (const result of results) counts[result.status]++;
      const summary = [`Queued ${counts.queued}`];
      if (counts.already_queued) summary.push(`already queued ${counts.already_queued}`);
      if (counts.already_reviewed) summary.push(`already reviewed ${counts.already_reviewed}`);
      if (counts.not_outdated) summary.push(`approval up to date ${counts.not_outdated}`);
      if (counts.error) summary.push(`failed ${counts.error}: ${results.find((r) => r.status === 'error')?.message}`);
      setBatchSummary(summary.join(', '));
    } catch (err) {
      setBatchSummary(err instanceof Error ? err.message : String(err));
    } finally {
      await reload();
      setBatchBusy(false);
    }
  };
  const [selectedTab, setSelectedTab] = useState(savedTab);
  const defaultTab = prsLoaded && approved.length === 0 ? 'history' : 'approved';
  const activeTab = selectedTab ?? defaultTab;
  useEffect(() => {
    if (prsLoaded && !prsError) setSelectedTab((tab) => tab ?? defaultTab);
  }, [defaultTab, prsLoaded, prsError]);
  const pickApprovedSort = (sort: ApprovedSort) => {
    if (sort === approvedSort) return;
    setApprovedSort(sort);
    setApprovedPage(1);
    try {
      localStorage.setItem(APPROVED_SORT_KEY, sort);
    } catch {
      // The selected sort still works if storage is unavailable.
    }
  };
  const pickTab = (tab: QueueTab) => {
    setSelectedTab(tab);
    try {
      localStorage.setItem(TAB_KEY, tab);
    } catch {
      // The selected tab still works if storage is unavailable.
    }
  };
  const goTo = (p: number) => {
    setPage(p);
    scrollToSection('history');
  };
  const c = overview?.counts;

  return (
    <div className="stack">
      <section className="stats">
        {(
          [
            ['Reviewing', c?.running],
            ['Queued', c?.queued],
            ['Waiting', c?.waiting],
            ['Done', c?.done],
            ['Failed', c?.failed],
          ] as const
        ).map(([label, n]) => (
          <div key={label} className="stat">
            <div className="stat-n">{n ?? '–'}</div>
            <div className="stat-label">{label}</div>
          </div>
        ))}
      </section>

      <section>
        <h2>In progress</h2>
        {active.length ? (
          <div className="grid">{active.map((j) => <ActiveCard key={j.id} job={j} />)}</div>
        ) : (
          <p className="empty">
            {loaded ? `Nothing to review. Watching GitHub for PRs that request @${overview?.me ?? 'you'}.` : 'Loading…'}
          </p>
        )}
        {!viewer && <ReviewNow repos={overview && 'settings' in overview ? overview.repos : []} />}
      </section>

      <section id="history">
        <nav className="subtabs" role="tablist" aria-label="Queue views">
          {([
            ['approved', 'Approved, not merged', approved.length],
            ['history', 'History', total],
          ] as const).map(([tab, label, count]) => (
            <button
              key={tab}
              type="button"
              id={`queue-${tab}-tab`}
              role="tab"
              aria-selected={activeTab === tab}
              aria-controls={`queue-${tab}-panel`}
              tabIndex={activeTab === tab ? 0 : -1}
              className={activeTab === tab ? 'active' : ''}
              onClick={() => pickTab(tab)}
              onKeyDown={(e) => {
                let next: QueueTab;
                switch (e.key) {
                  case 'ArrowLeft':
                  case 'ArrowRight':
                    next = tab === 'approved' ? 'history' : 'approved';
                    break;
                  case 'Home':
                    next = 'approved';
                    break;
                  case 'End':
                    next = 'history';
                    break;
                  default:
                    return;
                }
                e.preventDefault();
                pickTab(next);
                document.getElementById(`queue-${next}-tab`)?.focus();
              }}
            >
              {label} {count > 0 && <span className="count">{count}</span>}
            </button>
          ))}
        </nav>
        <div id="queue-approved-panel" role="tabpanel" aria-labelledby="queue-approved-tab" hidden={activeTab !== 'approved'}>
          {prsError && <p className="error">{prsError}</p>}
          <div className="row wrap-row prs-head">
            {approved.length > 0 && (
              <Segmented
                label="Sort"
                value={approvedSort}
                onChange={pickApprovedSort}
                options={[
                  ['newest', 'Newest first'],
                  ['oldest', 'Oldest first'],
                ]}
              />
            )}
            {!viewer && (
              <button type="button" className="btn btn-ghost btn-small push" disabled={!outdated.length || batchBusy} aria-busy={batchBusy} onClick={rereviewAll}>
                Re-review outdated ({outdated.length})
              </button>
            )}
          </div>
          <div role="status" className="small muted rereview-summary">{batchSummary}</div>
          {shownApproved.length ? (
            <div className="table-wrap">
              <table className="table clickable">
                <thead>
                  <tr>
                    <th>Pull request</th>
                    <th>Author</th>
                    <th>Approved</th>
                    <th>Why not merged</th>
                    <th>Findings</th>
                    {showRereview && <th className="rereview-cell">{viewer ? 'Follow-up' : 'Re-review'}</th>}
                  </tr>
                </thead>
                <tbody>
                  {shownApproved.map((p) => (
                    <tr key={`${p.repo}#${p.number}`} onClick={() => (window.location.hash = `#/jobs/${p.job.id}`)}>
                      <td>
                        <a href={p.url} className="repo" target="_blank" rel="noreferrer" onClick={(e) => e.stopPropagation()} title="Open on GitHub">
                          {p.repo}#{p.number}
                        </a>
                        <div className="truncate" title={p.title}>
                          {p.title}
                        </div>
                      </td>
                      <td>@{p.author}</td>
                      <td className="muted nowrap">
                        <a href={`#/jobs/${p.job.id}`} onClick={(e) => e.stopPropagation()} aria-label={`Open review for ${p.repo}#${p.number}`}>
                          {timeAgo(p.approvedAt)}
                        </a>
                        {p.reviewOutdated && <div className="small muted">on an older commit</div>}
                      </td>
                      <td>
                        {p.merge.status === 'off' && !p.merge.note ? (
                          <span className="muted small">Auto-merge off: merge it on GitHub</span>
                        ) : (
                          <AutoMerge p={p} onChange={reload} viewer={viewer} />
                        )}
                      </td>
                      <td>
                        <SeverityCounts counts={p.job.counts} />
                      </td>
                      {showRereview && (
                        <td className="rereview-cell">
                          {p.reviewOutdated && <Rereview p={p} onChange={reload} viewer={viewer} />}
                        </td>
                      )}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : !prsLoaded || !prsError ? (
            <p className="empty">{prsLoaded ? 'Nothing waiting: every PR you approved is merged.' : 'Loading…'}</p>
          ) : null}
          <Pager
            page={currentApprovedPage}
            size={PAGE_SIZE}
            total={approved.length}
            onPage={(p) => {
              setApprovedPage(p);
              scrollToSection('history');
            }}
            label="Approved pull request pages"
          />
        </div>
        <div id="queue-history-panel" role="tabpanel" aria-labelledby="queue-history-tab" hidden={activeTab !== 'history'}>
          {error && <p className="error">{error}</p>}
          {history.length ? (
            <div className="table-wrap">
              <table className="table clickable">
                <thead>
                  <tr>
                    <th>Pull request</th>
                    <th>Author</th>
                    <th>Result</th>
                    <th>Findings</th>
                    <th>Mode</th>
                    <th>Finished</th>
                  </tr>
                </thead>
                <tbody>
                  {history.map((j) => (
                    <tr key={j.id} onClick={() => (window.location.hash = `#/jobs/${j.id}`)}>
                      <td>
                        <a href={`#/jobs/${j.id}`} className="repo">
                          {j.repo}#{j.pr_number}
                        </a>
                        <div className="truncate" title={j.pr_title}>
                          {j.pr_title}
                        </div>
                      </td>
                      <td>@{j.author}</td>
                      <td>
                        <StateBadge state={j.state} />
                        {(j.state === 'skipped' || j.state === 'failed' || j.state === 'cancelled') && (
                          <div className="small muted truncate" title={j.error ?? j.skip_reason ?? j.step ?? ''}>
                            {j.state === 'failed' ? j.error : j.state === 'skipped' ? j.skip_reason : j.step}
                          </div>
                        )}
                      </td>
                      <td>{j.state === 'done' ? <SeverityCounts counts={j.counts} /> : <span className="muted">—</span>}</td>
                      <td className="muted">{modeLabel(j)}</td>
                      <td className="muted nowrap">{timeAgo(j.finished_at ?? j.updated_at)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : (
            <p className="empty">{data ? 'Finished reviews will show up here.' : 'Loading…'}</p>
          )}
          {data && <Pager page={data.page} size={data.size} total={total} onPage={goTo} label="History pages" />}
        </div>
      </section>
    </div>
  );
}
