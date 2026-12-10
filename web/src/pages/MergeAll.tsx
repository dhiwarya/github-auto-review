import { useEffect, useState } from 'react';
import { AUTO_MERGE_PAUSED_NOTE, ordinal, type MergeAllPage as PageData, type MergeAllRepo, type MergeAllRow, type MergeFirstPage, type MergeFirstQueue, type MergeFirstRequest } from '../../../src/types.ts';
import { getJson, postJson, useLiveReload, useStream, useTick } from '../api.ts';
import { AutoMergePause } from './AutoMergePause.tsx';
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

function useMergeFirst(reloadPrs: () => Promise<void>) {
  const [data, setData] = useState<MergeFirstPage | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<{ message: string; queue?: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [input, setInput] = useState('');
  const [confirmation, setConfirmation] = useState<{ pr: string; number: number; base: string } | null>(null);
  const [optimistic, setOptimistic] = useState<MergeFirstQueue | null>(null);
  const load = () => getJson<MergeFirstPage>('/api/merge-first')
    .then((result) => {
      setData(result);
      setLoadError(null);
    })
    .catch((e) => setLoadError(String(e.message ?? e)));
  useEffect(() => void load(), []);
  const triggerReload = useLiveReload(load, { minGapMs: 5000 });
  useStream((m) => {
    if (m.type === 'prs') triggerReload();
  });

  const prepare = async (pr: string, known?: { number: number; base: string }) => {
    const value = pr.trim();
    setInput(value);
    setConfirmation(null);
    setActionError(null);
    setBusy(true);
    try {
      const info = known ?? await getJson<{ base: string; number: number }>(`/api/merge-first/preview?pr=${encodeURIComponent(value)}`);
      setConfirmation({ pr: value, ...info });
    } catch (err) {
      setActionError({ message: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusy(false);
    }
  };

  const send = async (path: string, body: unknown, queue?: MergeFirstQueue, reordered?: MergeFirstQueue) => {
    setBusy(true);
    setActionError(null);
    setOptimistic(reordered ?? null);
    try {
      await postJson(path, body);
      if (path === '/api/merge-first') {
        setConfirmation(null);
        setInput('');
      }
      if (reordered) setData((current) => current && {
        ...current,
        queues: current.queues.map((item) => mergeQueueKey(item) === mergeQueueKey(reordered) ? reordered : item),
      });
    } catch (e) {
      setOptimistic(null);
      setActionError({ message: e instanceof Error ? e.message : String(e), queue: queue && mergeQueueKey(queue) });
    } finally {
      await Promise.all([load(), reloadPrs()]);
      setOptimistic(null);
      setBusy(false);
    }
  };

  const queues = (data?.queues ?? []).map((queue) => optimistic && mergeQueueKey(optimistic) === mergeQueueKey(queue) ? optimistic : queue);
  return {
    data, queues, loadError, actionError, busy, input, setInput, confirmation, prepare,
    dismiss: () => { setConfirmation(null); setActionError(null); },
    confirm: () => confirmation && send('/api/merge-first', { pr: confirmation.pr }),
    remove: (queue: MergeFirstQueue, number: number) => send('/api/merge-first/cancel', { repo: queue.repo, base: queue.base, number }, queue),
    reorder: (queue: MergeFirstQueue, items: MergeFirstRequest[]) => send(
      '/api/merge-first/order',
      { repo: queue.repo, base: queue.base, numbers: items.map((item) => item.number) },
      queue,
      { ...queue, items: items.map((item, index) => ({ ...item, position: index + 1 })) },
    ),
  };
}

const mergeQueueKey = ({ repo, base }: Pick<MergeFirstQueue, 'repo' | 'base'>) => `${repo}#${base}`;
const QUEUE_DRAG_TYPE = 'application/x-merge-queue';

function MergeQueueRows({ queue, request, showRepo }: { queue: MergeFirstQueue; request: ReturnType<typeof useMergeFirst>; showRepo: boolean }) {
  const [dragged, setDragged] = useState<number | null>(null);
  const [dropAt, setDropAt] = useState<number | null>(null);
  const { items } = queue;
  const { busy, actionError, reorder, remove } = request;
  const finishDrag = () => {
    setDragged(null);
    setDropAt(null);
  };
  const move = (from: number, to: number) => {
    if (busy || from < 0 || to < 0 || to >= items.length || from === to) return;
    const next = [...items];
    const [item] = next.splice(from, 1);
    next.splice(to, 0, item);
    void reorder(queue, next);
  };

  return (
    <tbody onDragLeave={(e) => {
      if (!(e.relatedTarget instanceof Node) || !e.currentTarget.contains(e.relatedTarget)) setDropAt(null);
    }}>
      {showRepo && <tr><th scope="rowgroup" colSpan={4} className="merge-queue-repo repo">{queue.repo}</th></tr>}
      {items.map((item, index) => (
        <tr
          key={item.number}
          className="merge-queue-item"
          draggable={!busy && items.length > 1}
          data-drop={dropAt === index ? 'before' : dropAt === items.length && index === items.length - 1 ? 'after' : undefined}
          onDragStart={(e) => {
            e.dataTransfer.setData(QUEUE_DRAG_TYPE, mergeQueueKey(queue));
            e.dataTransfer.effectAllowed = 'move';
            setDragged(item.number);
          }}
          onDragOver={(e) => {
            if (busy || dragged === null || !e.dataTransfer.types.includes(QUEUE_DRAG_TYPE)) return;
            e.preventDefault();
            e.dataTransfer.dropEffect = 'move';
            const { top, height } = e.currentTarget.getBoundingClientRect();
            setDropAt(index + (e.clientY >= top + height / 2 ? 1 : 0));
          }}
          onDrop={(e) => {
            if (busy || dragged === null || e.dataTransfer.getData(QUEUE_DRAG_TYPE) !== mergeQueueKey(queue)) return;
            e.preventDefault();
            const from = items.findIndex((p) => p.number === dragged);
            const { top, height } = e.currentTarget.getBoundingClientRect();
            const slot = index + (e.clientY >= top + height / 2 ? 1 : 0);
            finishDrag();
            move(from, slot > from ? slot - 1 : slot);
          }}
          onDragEnd={finishDrag}
        >
          <td className="merge-queue-handle muted" aria-hidden="true">⠿</td>
          <td className="muted">{item.position}</td>
          <td className="merge-queue-detail">
            <a className="merge-queue-title" href={item.url} target="_blank" rel="noreferrer" draggable={false} title={item.title ?? undefined}>
              #{item.number} {item.title}
            </a>
            <div className="small muted">
              added by {item.requestedBy} · until{' '}
              <time dateTime={item.expiresAt}>{new Date(item.expiresAt).toLocaleDateString([], { weekday: 'short' })} {clockTime(item.expiresAt)}</time>
              {' '}({timeAgo(item.expiresAt)})
            </div>
          </td>
          <td>
            <div className="merge-queue-actions">
              <button type="button" className="btn btn-ghost btn-small" aria-label="Move up" title="Move up" disabled={busy || index === 0} onClick={() => move(index, index - 1)}>↑</button>
              <button type="button" className="btn btn-ghost btn-small" aria-label="Move down" title="Move down" disabled={busy || index === items.length - 1} onClick={() => move(index, index + 1)}>↓</button>
              {item.canCancel && <button type="button" className="btn btn-ghost btn-small" disabled={busy} onClick={() => remove(queue, item.number)}>Remove</button>}
            </div>
          </td>
        </tr>
      ))}
      {queue.orderChangedBy && queue.orderChangedAt && <tr><td colSpan={4} className="small muted">Order changed by {queue.orderChangedBy} · {timeAgo(queue.orderChangedAt)}</td></tr>}
      {actionError?.queue === mergeQueueKey(queue) && <tr><td colSpan={4} className="error small"><span role="alert">{actionError.message}</span></td></tr>}
    </tbody>
  );
}

function MergeQueueTable({ branch, queues, request, accepting }: {
  branch: string;
  queues: MergeFirstQueue[];
  request: ReturnType<typeof useMergeFirst>;
  accepting: boolean;
}) {
  return (
    <section className="merge-queue-branch">
      <h3>Merge queue · {branch}</h3>
      {queues.length > 1 && <p className="small muted">Queues run independently for each repo.</p>}
      {!accepting && <p className="small muted">This queue will close when its remaining PRs leave.</p>}
      <table className="merge-queue-items" aria-label={`Merge queue · ${branch}`}>
        <colgroup>
          <col className="merge-queue-gutter" />
          <col className="merge-queue-gutter" />
          <col />
          <col className="merge-queue-actions-column" />
        </colgroup>
        {queues.length
          ? queues.map((queue) => <MergeQueueRows key={mergeQueueKey(queue)} queue={queue} request={request} showRepo={queues.length > 1} />)
          : <tbody><tr><td colSpan={4} className="small muted">Nothing queued for {branch}.</td></tr></tbody>}
      </table>
    </section>
  );
}

function MergeQueueSection({ request }: { request: ReturnType<typeof useMergeFirst> }) {
  const { data, queues, loadError, actionError, busy, input, setInput, confirmation, prepare, dismiss, confirm } = request;
  const configured = new Set(data?.branches ?? []);
  const branches = [...new Set([...configured, ...queues.map((queue) => queue.base)])];
  return (
    <section id="merge-first">
      <h2>Merge queue</h2>
      <p className="small muted">PRs here merge into their branch in this order. Other PRs in the same repo and branch wait until its queue is empty. Drag to reorder.</p>
      {data?.statusError && <p className="banner" role="status">{data.statusError}</p>}
      <form className="row wrap-row" onSubmit={(e) => { e.preventDefault(); if (!busy && !confirmation && input.trim()) void prepare(input); }}>
        <input
          type="text"
          aria-label="Pull request link, owner/repo#123, or repo#123"
          placeholder="repo#123, e.g. docs#500"
          value={input}
          onChange={(e) => setInput(e.target.value)}
          disabled={!!confirmation || busy}
        />
        <button className="btn btn-small" disabled={!data || !!confirmation || busy || !input.trim()}>Add to queue</button>
      </form>
      {confirmation && data && (
        <div className="row wrap-row small merge-queue-confirmation">
          <span>#{confirmation.number} joins the end of its repo’s queue in <strong>Merge queue · {confirmation.base}</strong>. Other PRs into {confirmation.base} in that repo wait and get a 'merge-order' check on GitHub while it's queued (at most {data.hours} hours).</span>
          <button className="btn btn-small" disabled={busy} onClick={confirm}>Confirm</button>
          <button className="btn btn-ghost btn-small" disabled={busy} onClick={dismiss}>Cancel</button>
        </div>
      )}
      {actionError && !queues.some((queue) => mergeQueueKey(queue) === actionError.queue) && <p className="error small" role="alert">{actionError.message}</p>}
      {loadError && <p className="error small" role="alert">{loadError}</p>}
      {branches.map((branch) => (
        <MergeQueueTable key={branch} branch={branch} queues={queues.filter((queue) => queue.base === branch)} request={request} accepting={configured.has(branch)} />
      ))}
    </section>
  );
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
  const text = at && status === 'waiting' ? `${note}. Rechecks at ${clockTime(at)}` : at && status === 'failed' ? `${note}. Retrying at ${clockTime(at)}` : note;
  const canHold = p.state === 'open' && (status === 'waiting' || status === 'blocked' || status === 'failed' || status === 'none');
  return (
    <div className="automerge">
      {text && <span className={`small ${status === 'failed' ? 'error' : status === 'waiting' ? '' : 'muted'}`}>{text}</span>}
      {!viewer && status === 'held' && note !== AUTO_MERGE_PAUSED_NOTE && (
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
  const mergeFirst = useMergeFirst(reload);
  const [filter, setFilter] = useState<Filter>(savedFilter);
  const [page, setPage] = useState(1);
  const matching = prs.filter((p) => matches(p, filter));
  const pages = Math.max(1, Math.ceil(matching.length / PAGE_SIZE));
  const current = Math.min(page, pages);
  const shown = matching.slice((current - 1) * PAGE_SIZE, current * PAGE_SIZE);
  const queuedPositions = new Map<string, number>(mergeFirst.queues.flatMap((queue) => queue.items.map((item) => [`${mergeQueueKey(queue)}#${item.number}`, item.position] as const)));
  const displayed = shown.map((p) => ({ p, position: queuedPositions.get(`${p.repo.toLowerCase()}#${p.baseRef}#${p.number}`) }));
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
      <AutoMergePause viewer={viewer} onChange={viewer ? undefined : reload} />
      <MergeQueueSection request={mergeFirst} />
      <section>
        <h2>Auto-merge for every PR</h2>
        <p className="small muted">
          Merges once everyone approves, or once more than half approve and the PR stays quiet for the configured time. Changes requested block the merge.
          PRs you're asked to review or have reviewed go through your own auto-merge.{!viewer && ' Hold a PR here to stop it.'}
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
                {displayed.map(({ p, position }) => (
                  <tr key={`${p.repo}#${p.number}`}>
                    <td>
                      <a href={p.url} className="repo" target="_blank" rel="noreferrer" title="Open on GitHub">
                        {p.repo}#{p.number}
                      </a>
                      {position && <span className="merge-queue-badge small">{ordinal(position)} in line</span>}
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
                      {p.state === 'open' && mergeFirst.data?.branches?.includes(p.baseRef) && !position && (
                        <button className="btn btn-ghost btn-small" disabled={mergeFirst.busy} onClick={() => {
                          void mergeFirst.prepare(`${p.repo}#${p.number}`, { base: p.baseRef, number: p.number });
                          scrollToSection('merge-first');
                        }}>Add to queue</button>
                      )}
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
