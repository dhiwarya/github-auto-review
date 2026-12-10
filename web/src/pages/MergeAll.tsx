import { useEffect, useState } from 'react';
import type { MergeAllPage as PageData, MergeAllRepo, MergeAllRow } from '../../../src/types.ts';
import { getJson, postJson, useLiveReload, useStream, useTick } from '../api.ts';
import { Segmented } from './SettingsControls.tsx';
import { clockTime, Pager, scrollToSection, timeAgo } from '../ui.tsx';

const PAGE_SIZE = 25;
const FILTER_KEY = 'merge-all-filter';

type Filter = 'approved' | 'open' | 'merged';
const FILTERS: [Filter, string][] = [
  ['approved', 'Approved'],
  ['open', 'All open'],
  ['merged', 'Merged here'],
];
const matches = (p: MergeAllRow, f: Filter) =>
  f === 'merged' ? p.state === 'merged' && p.mergedByApp : p.state === 'open' && !p.draft && (f === 'open' || p.approved);

function savedFilter(): Filter {
  try {
    const v = localStorage.getItem(FILTER_KEY);
    if (v === 'approved' || v === 'open' || v === 'merged') return v;
  } catch {
    // Storage can be blocked; the default works.
  }
  return 'approved';
}

function useMergeAll() {
  const [data, setData] = useState<PageData>({ repos: [], prs: [] });
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const load = () =>
    getJson<PageData>('/api/merge-all')
      .then((d) => {
        setData(d);
        setError(null);
      })
      .catch((e) => setError(String(e.message ?? e)))
      .finally(() => setLoaded(true));
  useEffect(() => void load(), []);
  const triggerReload = useLiveReload(load, { minGapMs: 5000 });
  useStream((m) => {
    if (m.type === 'prs') triggerReload();
  });
  return { ...data, loaded, error, reload: load };
}

function RepoLine({ r }: { r: MergeAllRepo }) {
  const where = r.excludeBranches.length ? `not into ${r.excludeBranches.join(', ')}` : 'any base branch';
  const state = !r.enabled ? 'Off' : !r.watched ? 'On, but the repo is switched off' : r.dryRun ? 'On, but nothing merges during the dry run' : `On: ${where}, ${r.delayMin} min after the approval`;
  return (
    <li>
      <strong>{r.repo}</strong> <span className={r.enabled && r.watched && !r.dryRun ? '' : 'muted'}>{state}</span>
    </li>
  );
}

function Approvals({ p }: { p: MergeAllRow }) {
  const total = p.approvals.length + p.objections.length + p.pending.length;
  const names = (l: string[]) => l.map((n) => (n.startsWith('team:') ? `team ${n.slice(5)}` : `@${n}`)).join(', ');
  return (
    <>
      <span className={p.approved ? 'verdict verdict-approved' : ''}>
        {p.approvals.length} of {total} approved
      </span>
      {p.approvals.length > 0 && <div className="small muted">{names(p.approvals)}</div>}
      {p.objections.length > 0 && <div className="small error">changes requested by {names(p.objections)}</div>}
      {p.pending.length > 0 && <div className="small muted">waiting for {names(p.pending)}</div>}
    </>
  );
}

function Status({ p, onChange, viewer }: { p: MergeAllRow; onChange: () => void; viewer: boolean }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const { status, note, at } = p.merge;
  const toggle = async (hold: boolean) => {
    setBusy(true);
    setError(null);
    try {
      await postJson('/api/merge-all/hold', { repo: p.repo, number: p.number, hold });
      onChange();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };
  if (status === 'merged') return <span className="small">{note}{p.mergedAt ? `, ${timeAgo(p.mergedAt)}` : ''}</span>;
  if (status === 'off') return <span className="muted small">{note || 'Off'}</span>;
  const text = at && status === 'waiting' ? `Merges at ${clockTime(at)}` : at && status === 'failed' ? `${note}. Retrying at ${clockTime(at)}` : note;
  const canHold = p.state === 'open' && (status === 'waiting' || status === 'blocked' || status === 'failed' || status === 'none');
  return (
    <div className="automerge">
      {text && <span className={`small ${status === 'failed' ? 'error' : status === 'waiting' ? '' : 'muted'}`}>{text}</span>}
      {!viewer && status === 'held' && (
        <button className="btn btn-ghost btn-small" disabled={busy} onClick={() => toggle(false)}>
          Resume
        </button>
      )}
      {!viewer && status === 'failed' && (
        <button className="btn btn-ghost btn-small" disabled={busy} onClick={() => toggle(false)}>
          Retry now
        </button>
      )}
      {!viewer && canHold && (
        <button className="btn btn-ghost btn-small" disabled={busy} onClick={() => toggle(true)} title="Don't update or merge this PR until you resume it">
          Hold
        </button>
      )}
      {error && <span className="error small">{error}</span>}
    </div>
  );
}

export function MergeAllPage({ viewer }: { viewer: boolean }) {
  useTick();
  const { repos, prs, loaded, error, reload } = useMergeAll();
  const [filter, setFilter] = useState<Filter>(savedFilter);
  const [page, setPage] = useState(1);
  const matching = prs.filter((p) => matches(p, filter));
  const pages = Math.max(1, Math.ceil(matching.length / PAGE_SIZE));
  const current = Math.min(page, pages);
  const shown = matching.slice((current - 1) * PAGE_SIZE, current * PAGE_SIZE);
  const pick = (f: Filter) => {
    setFilter(f);
    setPage(1);
    try {
      localStorage.setItem(FILTER_KEY, f);
    } catch {
      // Not remembered; fine.
    }
  };
  const anyOn = repos.some((r) => r.enabled);

  return (
    <div className="stack">
      <section>
        <h2>Auto-merge for every PR</h2>
        <p className="small muted">
          Merges any open PR, whoever reviewed it, once more than half of its reviewers approved and nobody's latest review asks for changes. A branch that is
          behind its base is updated first. It never comments, reviews or labels anything on the PR.{!viewer && ' Hold a PR here to stop it.'}
        </p>
        {repos.length > 0 && (
          <ul className="small plain-list">
            {repos.map((r) => (
              <RepoLine key={r.repo} r={r} />
            ))}
          </ul>
        )}
        {!viewer && (
          <p className="small muted">
            Change it per repo in <a href="#/settings">Settings</a>, under "Merge approved PRs (all PRs)".
          </p>
        )}
      </section>

      <section id="merge-all-prs">
        <div className="row wrap-row prs-head">
          <h2>
            Pull requests {matching.length > 0 && <span className="count">{matching.length}</span>}
          </h2>
          <Segmented label="Show" value={filter} onChange={pick} options={FILTERS} />
        </div>
        {error && <p className="error">{error}</p>}
        {shown.length ? (
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <th>Pull request</th>
                  <th>Author</th>
                  <th>Into</th>
                  <th>Approvals</th>
                  <th>Auto-merge</th>
                  <th>Checked</th>
                </tr>
              </thead>
              <tbody>
                {shown.map((p) => (
                  <tr key={`${p.repo}#${p.number}`}>
                    <td>
                      <a href={p.url} className="repo" target="_blank" rel="noreferrer" title="Open on GitHub">
                        {p.repo}#{p.number}
                      </a>
                      <div className="truncate" title={p.title}>
                        {p.title}
                      </div>
                    </td>
                    <td>@{p.author}</td>
                    <td className="nowrap">{p.baseRef}</td>
                    <td>
                      <Approvals p={p} />
                    </td>
                    <td>
                      <Status p={p} onChange={reload} viewer={viewer} />
                    </td>
                    <td className="muted nowrap">{timeAgo(p.checkedAt)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <p className="empty">
            {!loaded
              ? 'Loading…'
              : !anyOn
                ? `Switched off for every repo.${viewer ? '' : ' Turn on "Merge approved PRs (all PRs)" for a repo in Settings.'}`
                : filter === 'approved'
                  ? 'No open PR has enough approvals right now.'
                  : 'No pull requests match.'}
          </p>
        )}
        <Pager
          page={current}
          size={PAGE_SIZE}
          total={matching.length}
          onPage={(p) => {
            setPage(p);
            scrollToSection('merge-all-prs');
          }}
          label="Pull request pages"
        />
      </section>
    </div>
  );
}
