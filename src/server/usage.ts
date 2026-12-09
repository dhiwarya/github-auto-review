// Model usage converted to API prices, for the Leaderboard page. Claude runs carry the
// Claude CLI's own estimate; other runs are priced from their tokens (llm/pricing.ts).

import type { Db } from '../db.ts';
import { tokenCost } from '../llm/pricing.ts';
import type { Provider, UsageSummary } from '../types.ts';

const DAY_MS = 86_400_000;

interface Group {
  day: string;
  provider: Provider;
  model: string | null;
  runs: number;
  no_tokens: number;
  reported: number | null; // the CLI's own estimates, summed
  inp: number | null; // tokens of runs without an estimate
  cached: number | null;
  outp: number | null;
  all_inp: number | null;
  all_cached: number | null;
  all_out: number | null;
}

// `days`: how many calendar days back, today included; 0 for everything.
// `tzMinutes`: the viewer's offset from UTC, so days start at their midnight.
export function usageSummary(db: Db, days: number, tzMinutes: number, now = Date.now()): UsageSummary {
  const shift = tzMinutes * 60_000;
  const today = Math.floor((now + shift) / DAY_MS) * DAY_MS; // local midnight, as if it were UTC
  const since = days > 0 ? new Date(today - (days - 1) * DAY_MS - shift).toISOString() : '';
  const modifier = `${tzMinutes >= 0 ? '+' : ''}${tzMinutes} minutes`;

  const groups = db.all<Group>(
    `SELECT date(created_at, ?) AS day, provider, model, COUNT(*) AS runs, SUM(input_tokens IS NULL) AS no_tokens,
       SUM(cost_usd) AS reported,
       SUM(CASE WHEN cost_usd IS NULL THEN input_tokens END) AS inp,
       SUM(CASE WHEN cost_usd IS NULL THEN cached_input_tokens END) AS cached,
       SUM(CASE WHEN cost_usd IS NULL THEN output_tokens END) AS outp,
       SUM(input_tokens) AS all_inp, SUM(cached_input_tokens) AS all_cached, SUM(output_tokens) AS all_out
     FROM runs WHERE created_at >= ? GROUP BY day, provider, model`,
    modifier, since,
  );
  const reviews = db.get<{ n: number }>(`SELECT COUNT(DISTINCT job_id) AS n FROM runs WHERE created_at >= ?`, since)?.n ?? 0;

  const providers = new Map<Provider, { cost: number; tokens: number; runs: number }>();
  const daily = new Map<string, Record<Provider, number>>();
  const unpricedModels = new Set<string>();
  let unpricedRuns = 0;
  let noTokens = 0;
  let runs = 0;
  let input = 0;
  let cached = 0;
  for (const g of groups) {
    runs += g.runs;
    noTokens += g.no_tokens;
    input += g.all_inp ?? 0;
    cached += g.all_cached ?? 0;
    let cost = g.reported ?? 0;
    if (g.inp !== null || g.outp !== null) {
      const priced = tokenCost(g.model, g.inp ?? 0, g.cached ?? 0, g.outp ?? 0);
      if (priced === null) {
        unpricedModels.add(g.model ?? `${g.provider} default model`);
        unpricedRuns += g.runs - g.no_tokens;
      } else cost += priced;
    }
    const p = providers.get(g.provider) ?? { cost: 0, tokens: 0, runs: 0 };
    p.cost += cost;
    p.tokens += (g.all_inp ?? 0) + (g.all_out ?? 0);
    p.runs += g.runs;
    providers.set(g.provider, p);
    const d = daily.get(g.day) ?? { claude: 0, codex: 0 };
    d[g.provider] += cost;
    daily.set(g.day, d);
  }

  // Every day in the range, so quiet days show as gaps rather than disappearing.
  const first = days > 0 ? today - (days - 1) * DAY_MS : [...daily.keys()].sort().map((d) => Date.parse(`${d}T00:00:00Z`))[0] ?? today;
  const series: UsageSummary['daily'] = [];
  for (let t = first; t <= today; t += DAY_MS) {
    const date = new Date(t).toISOString().slice(0, 10);
    series.push({ date, ...(daily.get(date) ?? { claude: 0, codex: 0 }) });
  }

  const total = [...providers.values()].reduce((sum, p) => sum + p.cost, 0);
  return {
    days,
    total,
    reviews,
    runs,
    cacheHitRate: input > 0 ? cached / input : null,
    providers: (['claude', 'codex'] as const)
      .filter((p) => providers.has(p))
      .map((provider) => {
        const p = providers.get(provider)!;
        return { provider, cost: p.cost, share: total > 0 ? p.cost / total : 0, tokens: p.tokens, runs: p.runs };
      }),
    daily: series,
    noTokens,
    unpriced: { runs: unpricedRuns, models: [...unpricedModels].sort() },
  };
}
