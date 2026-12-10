import { useCallback, useEffect, useRef, useState } from 'react';
import type { HistoryPage, Job, Overview, StreamMessage, ViewerOverview } from '../../src/types.ts';

export async function getJson<T>(path: string): Promise<T> {
  const res = await fetch(path);
  if (!res.ok) throw new Error((await res.json().catch(() => null))?.error ?? res.statusText);
  return res.json() as Promise<T>;
}

// Errors carry the server's response body, e.g. per-field issues from a settings save.
export class ApiError extends Error {
  readonly data: unknown;
  constructor(message: string, data: unknown) {
    super(message);
    this.data = data;
  }
}

export async function sendJson<T = unknown>(method: 'POST' | 'PUT', path: string, body: unknown = {}): Promise<T> {
  const res = await fetch(path, {
    method,
    headers: { 'content-type': 'application/json', 'x-auto-reviewer': '1' },
    body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => null);
  if (!res.ok) throw new ApiError(data?.error ?? res.statusText, data);
  return data as T;
}

export const postJson = <T = unknown>(path: string, body: unknown = {}) => sendJson<T>('POST', path, body);

type Listener = (msg: StreamMessage) => void;
const listeners = new Set<Listener>();
const resyncListeners = new Set<() => void>();
const INITIAL_RECONNECT_DELAY_MS = 2000;
let source: EventSource | null = null;
let needsResync = false;
let reconnectTimer: number | null = null;
let reconnectDelayMs = INITIAL_RECONNECT_DELAY_MS;

function ensureStream() {
  if (source || reconnectTimer !== null) return;
  const stream = new EventSource('/api/stream');
  source = stream;
  stream.onerror = () => {
    if (source !== stream) return;
    needsResync = true;
    if (stream.readyState !== EventSource.CLOSED) return;

    stream.close();
    source = null;
    reconnectTimer = window.setTimeout(() => {
      reconnectTimer = null;
      ensureStream();
    }, reconnectDelayMs);
    reconnectDelayMs = Math.min(reconnectDelayMs * 2, 30_000);
  };
  stream.onopen = () => {
    if (source !== stream) return;
    reconnectDelayMs = INITIAL_RECONNECT_DELAY_MS;
    if (!needsResync) return;
    needsResync = false;
    for (const resync of resyncListeners) resync();
  };
  stream.onmessage = (e) => {
    const msg = JSON.parse(e.data) as StreamMessage;
    for (const l of listeners) l(msg);
  };
}

export function useStream(listener: Listener) {
  const ref = useRef(listener);
  ref.current = listener;
  useEffect(() => {
    ensureStream();
    const l: Listener = (m) => ref.current(m);
    listeners.add(l);
    return () => void listeners.delete(l);
  }, []);
}

export function useResync(callback: () => void) {
  const ref = useRef(callback);
  ref.current = callback;
  useEffect(() => {
    ensureStream();
    const resync = () => ref.current();
    resyncListeners.add(resync);
    return () => void resyncListeners.delete(resync);
  }, []);
}

export function useLiveReload(load: () => void, { minGapMs }: { minGapMs: number }) {
  const loadRef = useRef(load);
  loadRef.current = load;
  const pending = useRef({ stale: false, timer: null as number | null, lastRun: -Infinity });

  const trigger = useCallback(() => {
    const state = pending.current;
    state.stale = true;
    if (document.hidden || state.timer !== null) return;

    const remaining = state.lastRun + minGapMs - performance.now();
    state.timer = window.setTimeout(() => {
      state.timer = null;
      if (document.hidden) return;
      state.stale = false;
      state.lastRun = performance.now();
      loadRef.current();
    }, remaining > 0 ? Math.ceil(remaining) : 300);
  }, [minGapMs]);

  useEffect(() => {
    const state = pending.current;
    const onVisibilityChange = () => {
      if (!document.hidden && state.stale) trigger();
    };
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => {
      document.removeEventListener('visibilitychange', onVisibilityChange);
      if (state.timer !== null) window.clearTimeout(state.timer);
      state.timer = null;
    };
  }, [trigger]);
  useResync(trigger);
  return trigger;
}

export function useOverview(): Overview | ViewerOverview | null {
  const [overview, setOverview] = useState<Overview | ViewerOverview | null>(null);
  const load = () => getJson<Overview | ViewerOverview>('/api/overview').then(setOverview).catch(() => {});
  useEffect(() => void load(), []);
  useResync(load);
  useStream((m) => m.type === 'overview' && setOverview(m.overview));
  return overview;
}

const ACTIVE_STATES = new Set(['queued', 'running', 'waiting']);

// Queued, running and waiting jobs, kept live.
export function useJobs(): { jobs: Job[]; loaded: boolean } {
  const [jobs, setJobs] = useState<Job[]>([]);
  const [loaded, setLoaded] = useState(false);
  const load = () =>
    getJson<Job[]>('/api/jobs?active=1')
      .then(setJobs)
      .catch(() => {})
      .finally(() => setLoaded(true));
  useEffect(() => void load(), []);
  useResync(load);
  useStream((m) => {
    if (m.type !== 'job') return;
    setJobs((prev) => {
      const rest = prev.filter((j) => j.id !== m.job.id);
      return ACTIVE_STATES.has(m.job.state) ? [m.job, ...rest].sort((a, b) => b.id - a.id) : rest;
    });
  });
  return { jobs, loaded };
}

// One page of finished jobs. Reloaded when a job finishes or changes after finishing.
export function useHistory(page: number, size: number): { data: HistoryPage | null; error: string | null } {
  const [data, setData] = useState<HistoryPage | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [version, setVersion] = useState(0);
  useEffect(() => {
    let live = true;
    getJson<HistoryPage>(`/api/history?page=${page}&size=${size}`)
      .then((d) => live && (setData(d), setError(null)))
      .catch((e) => live && setError(String(e.message ?? e)));
    return () => void (live = false);
  }, [page, size, version]);
  const triggerReload = useLiveReload(() => setVersion((v) => v + 1), { minGapMs: 2000 });
  useStream((m) => {
    if (m.type === 'job' && !ACTIVE_STATES.has(m.job.state)) triggerReload();
  });
  return { data, error };
}

// Re-renders every few seconds so relative times stay fresh.
export function useTick(ms = 15_000) {
  const [, set] = useState(0);
  useEffect(() => {
    const t = setInterval(() => set((n) => n + 1), ms);
    return () => clearInterval(t);
  }, [ms]);
}
