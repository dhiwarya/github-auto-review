import { useEffect, useState } from 'react';
import { AUTO_MERGE_PAUSED_NOTE, type AutoMergeState } from '../../../src/types.ts';
import { getJson, postJson, useLiveReload, useStream } from '../api.ts';
import { clockTime, timeAgo } from '../ui.tsx';

export function AutoMergePause({ viewer, onChange }: { viewer: boolean; onChange?: () => Promise<void> }) {
  const [state, setState] = useState<AutoMergeState | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const load = () => getJson<AutoMergeState>('/api/auto-merge')
    .then((data) => {
      setState(data);
      setLoadError(null);
    })
    .catch((err: Error) => setLoadError(err.message));
  useEffect(() => void load(), []);
  const triggerReload = useLiveReload(load, { minGapMs: 1000 });
  useStream((m) => {
    if (m.type === 'prs') triggerReload();
  });

  const toggle = async () => {
    if (!state || !onChange) return;
    setBusy(true);
    setActionError(null);
    try {
      setState(await postJson<AutoMergeState>('/api/auto-merge', { paused: !state.paused }));
      setLoadError(null);
      await onChange();
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  if (!state?.paused && !(onChange && state) && !loadError && !actionError) return null;

  return (
    <section aria-label="Auto-merge pause">
      {state?.paused && (
        <div className="banner" role="status">
          <strong>{AUTO_MERGE_PAUSED_NOTE}</strong> (since <time dateTime={state.at}>{clockTime(state.at)}</time>, {timeAgo(state.at)}, by {state.by}).{' '}
          {viewer ? 'Nothing is merged or updated until the owner continues it.' : 'Nothing is merged or updated until you continue.'}
        </div>
      )}
      {onChange && state && (
        <div className="row wrap-row">
          <button type="button" className="btn btn-small" disabled={busy} onClick={toggle}>
            {state.paused ? 'Continue auto-merge' : 'Pause auto-merge'}
          </button>
          {!state.paused && <span className="small muted">Auto-merge is running</span>}
        </div>
      )}
      {loadError && <p className="error small" role="alert">{loadError}</p>}
      {actionError && <p className="error small" role="alert">{actionError}</p>}
    </section>
  );
}
