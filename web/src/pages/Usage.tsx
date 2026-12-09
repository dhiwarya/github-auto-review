import { useEffect, useState } from 'react';
import type { Provider, UsageSummary } from '../../../src/types.ts';
import { getJson, useStream } from '../api.ts';
import { Segmented } from './SettingsControls.tsx';
import { compact } from '../ui.tsx';

const DAYS_KEY = 'usage-days';
const RANGES: [string, string][] = [
  ['7', '7 days'],
  ['30', '30 days'],
  ['90', '90 days'],
  ['0', 'All'],
];
const NAMES: Record<Provider, string> = { claude: 'Claude', codex: 'Codex' };
const ORDER: Provider[] = ['claude', 'codex'];

const usd = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', minimumFractionDigits: 2, maximumFractionDigits: 2 });
const day = new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });
const dayLabel = (date: string) => day.format(new Date(`${date}T00:00:00Z`));

function savedDays(): string {
  try {
    const v = localStorage.getItem(DAYS_KEY);
    if (v && RANGES.some(([k]) => k === v)) return v;
  } catch {
    // Storage can be blocked; the default works.
  }
  return '30';
}

// A round top for the y axis, and its gridline step.
function scale(max: number): { top: number; step: number } {
  if (max <= 0) return { top: 1, step: 0.25 };
  const raw = max / 4;
  const mag = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 2.5, 5, 10].map((m) => m * mag).find((s) => s >= raw)!;
  return { top: step * Math.ceil(max / step), step };
}

function DailyChart({ data }: { data: UsageSummary['daily'] }) {
  const [hover, setHover] = useState<number | null>(null);
  const totals = data.map((d) => d.claude + d.codex);
  const { top, step } = scale(Math.max(0, ...totals));
  const ticks: number[] = [];
  for (let v = 0; v <= top + step / 2; v += step) ticks.push(v);
  // About seven date labels, whatever the range.
  const every = Math.max(1, Math.ceil(data.length / 7));
  const shown = hover !== null ? data[hover] : null;

  return (
    <div className="usage-chart" onMouseLeave={() => setHover(null)}>
      <div className="usage-plot">
        <div className="usage-grid" aria-hidden>
          {ticks.map((t) => (
            <div key={t} className="usage-gridline" style={{ bottom: `${(t / top) * 100}%` }}>
              <span>{usd.format(t)}</span>
            </div>
          ))}
        </div>
        <div className="usage-bars" role="img" aria-label="Daily cost at API prices, Claude and Codex stacked">
          {data.map((d, i) => {
            const total = totals[i];
            return (
              <div
                key={d.date}
                className={`usage-col${hover === i ? ' hover' : ''}`}
                onMouseEnter={() => setHover(i)}
                onFocus={() => setHover(i)}
                tabIndex={0}
                aria-label={`${dayLabel(d.date)}: ${usd.format(total)}`}
              >
                <div className="usage-stack" style={{ height: `${(total / top) * 100}%` }}>
                  {[...ORDER].reverse().map((p) =>
                    d[p] > 0 ? <div key={p} className={`usage-seg usage-${p}`} style={{ flexGrow: d[p] }} /> : null,
                  )}
                </div>
              </div>
            );
          })}
        </div>
        {shown && (
          <div className="usage-tip" style={{ left: `${Math.min(85, Math.max(15, ((hover! + 0.5) / data.length) * 100))}%` }}>
            <strong>{dayLabel(shown.date)}</strong>
            {ORDER.map((p) => (
              <div key={p} className="usage-tip-row">
                <span className={`usage-dot usage-${p}`} />
                {NAMES[p]}
                <span className="usage-num">{usd.format(shown[p])}</span>
              </div>
            ))}
            <div className="usage-tip-row usage-tip-total">
              Total<span className="usage-num">{usd.format(shown.claude + shown.codex)}</span>
            </div>
          </div>
        )}
      </div>
      <div className="usage-axis" aria-hidden>
        {data.map((d, i) => (
          <span key={d.date}>{i % every === 0 || i === data.length - 1 ? dayLabel(d.date) : ''}</span>
        ))}
      </div>
    </div>
  );
}

export function UsagePanel() {
  const [days, setDays] = useState(savedDays);
  const [data, setData] = useState<UsageSummary | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [table, setTable] = useState(false);
  const [version, setVersion] = useState(0);

  useEffect(() => {
    const tz = -new Date().getTimezoneOffset();
    getJson<UsageSummary>(`/api/usage?days=${days}&tz=${tz}`)
      .then((d) => {
        setData(d);
        setError(null);
      })
      .catch((e) => setError(String(e.message ?? e)));
  }, [days, version]);
  // New runs land when a review finishes.
  useStream((m) => m.type === 'job' && m.job.state === 'done' && setVersion((v) => v + 1));

  const pick = (v: string) => {
    setDays(v);
    try {
      localStorage.setItem(DAYS_KEY, v);
    } catch {
      // Not remembered; fine.
    }
  };

  const notes = [
    data?.noTokens ? `${data.noTokens} run${data.noTokens === 1 ? '' : 's'} reported no token data (most stopped early).` : '',
    data?.unpriced.runs ? `No known price for ${data.unpriced.models.join(', ')} (${data.unpriced.runs} runs).` : '',
  ].filter(Boolean);

  return (
    <section className="usage">
      <div className="row wrap-row usage-head">
        <h2>Usage at API prices</h2>
        <Segmented label="Period" value={days} onChange={pick} options={RANGES} />
      </div>
      {error && <p className="error">{error}</p>}
      {!data ? (
        !error && <p className="empty">Loading…</p>
      ) : (
        <div className="usage-body">
          <div className="usage-summary">
            <div className="usage-total">{usd.format(data.total)}</div>
            <p className="small muted">
              {data.reviews.toLocaleString('en-US')} reviews · {data.runs.toLocaleString('en-US')} model runs · API estimate · USD
              {data.cacheHitRate !== null && (
                <>
                  <br />
                  {(data.cacheHitRate * 100).toFixed(1)}% cache hit rate
                </>
              )}
              <br />
              Reviews run on your subscriptions; this is what the same tokens would cost on the API.
              {notes.length > 0 && (
                <>
                  <br />
                  {notes.join(' ')} These totals don't include them.
                </>
              )}
            </p>
            <ul className="usage-providers">
              {data.providers.map((p) => (
                <li key={p.provider}>
                  <div className="usage-provider">
                    <span className={`usage-dot usage-${p.provider}`} />
                    <strong>{NAMES[p.provider]}</strong>
                    <span className="usage-num">{usd.format(p.cost)}</span>
                  </div>
                  <div className="small muted">
                    {Math.round(p.share * 1000) / 10}% of known cost · {compact(p.tokens)} tokens
                  </div>
                </li>
              ))}
            </ul>
          </div>
          <div className="usage-daily">
            <div className="row usage-daily-head">
              <strong>Daily cost</strong>
              <button className="btn btn-ghost btn-small" onClick={() => setTable((t) => !t)}>
                {table ? 'View chart' : 'View daily data'}
              </button>
            </div>
            {table ? (
              <div className="table-wrap usage-table">
                <table className="table numeric">
                  <thead>
                    <tr>
                      <th>Day</th>
                      <th>Claude</th>
                      <th>Codex</th>
                      <th>Total</th>
                    </tr>
                  </thead>
                  <tbody>
                    {[...data.daily].reverse().map((d) => (
                      <tr key={d.date}>
                        <td>{dayLabel(d.date)}</td>
                        <td>{usd.format(d.claude)}</td>
                        <td>{usd.format(d.codex)}</td>
                        <td>{usd.format(d.claude + d.codex)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            ) : (
              <DailyChart data={data.daily} />
            )}
          </div>
        </div>
      )}
    </section>
  );
}
