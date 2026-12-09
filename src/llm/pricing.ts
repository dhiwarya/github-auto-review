// What a model run would cost at API prices. The app runs on subscriptions, which bill
// differently; this is an estimate for comparison only.
//
// US dollars per million tokens. Input counts every prompt token; cached input is the part
// served from the provider's prompt cache. Prices as published by Anthropic and OpenAI in
// December 2026 (standard tier, short context). Update them here when they change.

export interface Price {
  input: number;
  cachedInput: number;
  output: number;
}

const PRICES: Record<string, Price> = {
  // Claude. The Claude CLI reports its own estimate for each run, which is used instead
  // when present (it also counts cache writes, which these totals can't tell apart).
  'claude-fable-5-2': { input: 8, cachedInput: 0.2, output: 40 },
  'claude-fable-5-1': { input: 10, cachedInput: 1, output: 50 },
  'claude-fable-5': { input: 10, cachedInput: 1, output: 50 },
  'claude-opus-5-5': { input: 4, cachedInput: 0.2, output: 20 },
  'claude-opus-5': { input: 5, cachedInput: 0.5, output: 25 },
  'claude-opus-4-8': { input: 5, cachedInput: 0.5, output: 25 },
  'claude-opus-4-7': { input: 5, cachedInput: 0.5, output: 25 },
  'claude-opus-4-6': { input: 5, cachedInput: 0.5, output: 25 },
  'claude-sonnet-5-5': { input: 2, cachedInput: 0.1, output: 10 },
  'claude-sonnet-5': { input: 2, cachedInput: 0.2, output: 10 },
  'claude-sonnet-4-6': { input: 3, cachedInput: 0.3, output: 15 },
  'claude-haiku-5-5': { input: 0.1, cachedInput: 0.01, output: 0.5 },
  'claude-haiku-4-5': { input: 1, cachedInput: 0.1, output: 5 },
  // OpenAI (Codex).
  'gpt-6.2-sol': { input: 2, cachedInput: 0.1, output: 10 },
  'gpt-6.1-sol': { input: 2, cachedInput: 0.1, output: 10 },
  'gpt-6-sol': { input: 2, cachedInput: 0.2, output: 10 },
  'gpt-6.2-astra': { input: 8, cachedInput: 0.4, output: 40 },
  'gpt-6.1-terra': { input: 1, cachedInput: 0.05, output: 5 },
};

// Exact id first, then a dated or suffixed variant of a known id ("claude-opus-5-5-20261101").
export function priceOf(model: string | null): Price | null {
  if (!model) return null;
  const id = model.toLowerCase().replace(/\[.*\]$/, '');
  if (PRICES[id]) return PRICES[id];
  const known = Object.keys(PRICES)
    .filter((k) => id.startsWith(`${k}-`) || id.startsWith(`${k}@`))
    .sort((a, b) => b.length - a.length)[0];
  return known ? PRICES[known] : null;
}

// Null when the model's price isn't known.
export function tokenCost(model: string | null, input: number, cached: number, output: number): number | null {
  const p = priceOf(model);
  if (!p) return null;
  const fresh = Math.max(0, input - cached);
  return (fresh * p.input + cached * p.cachedInput + output * p.output) / 1_000_000;
}
