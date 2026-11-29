// Token Launch Radar — value model, fitted at run time from the sealed snapshot.
//
// The board ranks pre-token protocols by an implied value: what a token would be
// worth if the protocol's record stayed as it is. Nothing here predicts whether or
// when a token is issued; the implied value is this entry's own claim.
//
// The model is fitted, not asserted. The snapshot's live-token protocols — the ones
// that record a market cap — are the training set. On them we fit, by ordinary
// least squares:
//
//   log10(market cap) = a + b * log10(TVL) + c * growth* + d * log10(age_days + 1)
//
// where growth* is the 7-day TVL change in per cent, clamped to [-25, +25] and
// divided by 100. The clamp is part of the fit: a single week of flow is not
// allowed to move a valuation by more than the fit's own slope times a quarter.
// The same fit is repeated on five deterministic folds (every fifth protocol by
// slug order held out) so the dashboard can report held-out R-squared honestly.
// A protocol's implied value is then base x growth factor x age factor, where
// base = 10^(a + b*log10(TVL)), growth factor = 10^(c*growth*), age factor =
// 10^(d*log10(age+1)). No protocol name is ever special-cased: one function
// scores every row, and the coefficients come from the snapshot in this run.
//
// Token odds come from a second fit on the whole snapshot: a logistic regression
// (batch gradient descent, fixed steps, no randomness) of "records a token" on
// log10(TVL) and age in years. The odds are the peers' record — how often
// protocols this big and this old record a token — not a forecast.
//
// Farm plans are generated from each protocol's own record (category, chains,
// TVL, age): the capital scales with TVL, the hold with age, the action with the
// category. Every step states what it costs and how long it takes.

/** One protocol as the sealed snapshot carries it: exactly ten fields. */
export interface SnapshotProtocol {
  slug: string;
  name: string;
  category: string | null;
  chains: string[];
  tvl_usd: number;
  change_7d: number | null;
  mcap_usd: number | null;
  listed_at: string | null;
  gecko_id: string | null;
  symbol: string | null;
}

/** The whole sealed snapshot document. */
export interface Snapshot {
  as_of: string;
  source: string;
  floor_usd: number;
  protocols: SnapshotProtocol[];
  watchlist: string[];
}

/** Why the snapshot is not one this model can score. */
export class SnapshotError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SnapshotError';
  }
}

const DAY_MS = 86_400_000;
/** The growth clamp, in per cent: one week of flow moves a valuation this far. */
export const GROWTH_CLAMP: [number, number] = [-25, 25];
/** Age in days assumed when the snapshot records no listing date (its median). */
export const UNKNOWN_AGE_DAYS = 677;
/** How many live-token protocols the dashboard's Live view carries, by market cap. */
export const LIVE_ROWS = 36;
/** Logistic-regression training: fixed step count and rate, so runs agree. */
const ODDS_STEPS = 1500;
const ODDS_RATE = 0.05;

/** A finite number, else `fallback`. */
function finite(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

/** Whole days from `listedAt` to `asOf`; null when the listing date is absent. */
export function ageDays(asOf: string, listedAt: string | null): number | null {
  if (listedAt === null) return null;
  const a = Date.parse(`${asOf}T00:00:00Z`);
  const b = Date.parse(`${listedAt}T00:00:00Z`);
  if (!Number.isFinite(a) || !Number.isFinite(b)) return null;
  return Math.max(0, Math.floor((a - b) / DAY_MS));
}

/** The growth feature: clamped per cent, as a fraction. */
function growthFeature(p: SnapshotProtocol): number {
  const g = finite(p.change_7d, 0);
  return Math.min(GROWTH_CLAMP[1], Math.max(GROWTH_CLAMP[0], g)) / 100;
}

/** The value model's features: [1, log10 TVL, clamped growth, log10(age + 1)]. */
function valueFeatures(p: SnapshotProtocol, asOf: string): number[] {
  const age = ageDays(asOf, p.listed_at) ?? UNKNOWN_AGE_DAYS;
  return [1, Math.log10(Math.max(1, p.tvl_usd)), growthFeature(p), Math.log10(age + 1)];
}

/** Solve a small square system by Gaussian elimination with partial pivoting. */
function solveLinear(matrix: number[][], rhs: number[]): number[] {
  const n = rhs.length;
  const m = matrix.map((row, i) => [...row, rhs[i]!]);
  for (let col = 0; col < n; col++) {
    let pivot = col;
    for (let r = col + 1; r < n; r++) if (Math.abs(m[r]![col]!) > Math.abs(m[pivot]![col]!)) pivot = r;
    const tmp = m[col]!;
    m[col] = m[pivot]!;
    m[pivot] = tmp;
    const d = m[col]![col]!;
    if (d === 0) throw new SnapshotError('value model: singular fit matrix');
    for (let j = col; j <= n; j++) m[col]![j]! /= d;
    for (let r = 0; r < n; r++) {
      if (r === col) continue;
      const f = m[r]![col]!;
      if (f === 0) continue;
      for (let j = col; j <= n; j++) m[r]![j]! -= f * m[col]![j]!;
    }
  }
  return m.map((row) => row[n]!);
}

/** Ordinary least squares of `target` on `features` over `rows`. */
function leastSquares<T>(rows: T[], features: (row: T) => number[], target: (row: T) => number): number[] {
  const k = features(rows[0]!).length;
  const xtx: number[][] = Array.from({ length: k }, () => new Array<number>(k).fill(0));
  const xty: number[] = new Array<number>(k).fill(0);
  for (const row of rows) {
    const x = features(row);
    const y = target(row);
    for (let i = 0; i < k; i++) {
      xty[i]! += x[i]! * y;
      for (let j = 0; j < k; j++) xtx[i]![j]! += x[i]! * x[j]!;
    }
  }
  return solveLinear(xtx, xty);
}

/** R-squared of a fitted line against its targets. */
function rSquared<T>(rows: T[], features: (row: T) => number[], target: (row: T) => number, beta: number[]): number {
  const ys = rows.map(target);
  const mean = ys.reduce((a, b) => a + b, 0) / ys.length;
  let ssRes = 0;
  let ssTot = 0;
  rows.forEach((row, i) => {
    const pred = features(row).reduce((acc, x, j) => acc + x * beta[j]!, 0);
    ssRes += (ys[i]! - pred) ** 2;
    ssTot += (ys[i]! - mean) ** 2;
  });
  return ssTot === 0 ? 0 : 1 - ssRes / ssTot;
}

/** The fitted value model: coefficients, fit size, in-sample and held-out scores. */
export interface ValueModel {
  intercept: number;
  tvl_coef: number;
  growth_coef: number;
  age_coef: number;
  growth_clamp: [number, number];
  fit_n: number;
  r2: number;
  mae_dex: number;
  cv_r2: number[];
  cv_mean: number;
}

/**
 * Fit the value model on the protocols that record a positive market cap and a
 * positive TVL. A market cap of -1 is the snapshot's sentinel for "no figure",
 * not a value, so it is left out with the nulls.
 */
export function fitValueModel(snapshot: Snapshot): ValueModel {
  const train = snapshot.protocols.filter((p) => (p.mcap_usd ?? 0) > 0 && p.tvl_usd > 0);
  if (train.length < 10) throw new SnapshotError(`value model: only ${train.length} protocols record a market cap`);
  const features = (p: SnapshotProtocol) => valueFeatures(p, snapshot.as_of);
  const target = (p: SnapshotProtocol) => Math.log10(p.mcap_usd!);
  const beta = leastSquares(train, features, target);
  const r2 = rSquared(train, features, target, beta);
  const mae =
    train.reduce((acc, p) => {
      const pred = features(p).reduce((s, x, j) => s + x * beta[j]!, 0);
      return acc + Math.abs(target(p) - pred);
    }, 0) / train.length;
  // Five deterministic folds: every fifth protocol by slug order is held out.
  const ordered = [...train].sort((a, b) => (a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0));
  const cvR2: number[] = [];
  for (let fold = 0; fold < 5; fold++) {
    const test = ordered.filter((_, i) => i % 5 === fold);
    const rest = ordered.filter((_, i) => i % 5 !== fold);
    const b = leastSquares(rest, features, target);
    cvR2.push(rSquared(test, features, target, b));
  }
  return {
    intercept: beta[0]!,
    tvl_coef: beta[1]!,
    growth_coef: beta[2]!,
    age_coef: beta[3]!,
    growth_clamp: GROWTH_CLAMP,
    fit_n: train.length,
    r2,
    mae_dex: mae,
    cv_r2: cvR2,
    cv_mean: cvR2.reduce((a, b) => a + b, 0) / cvR2.length,
  };
}

/** One protocol's implied value and the three factors that make it. */
export interface Implied {
  implied: number;
  base: number;
  growth_pct: number;
  growth_factor: number;
  age_factor: number;
  age: number | null;
}

export function impliedValue(p: SnapshotProtocol, asOf: string, model: ValueModel): Implied {
  const age = ageDays(asOf, p.listed_at);
  const base = 10 ** (model.intercept + model.tvl_coef * Math.log10(Math.max(1, p.tvl_usd)));
  const growthPct = Math.min(GROWTH_CLAMP[1], Math.max(GROWTH_CLAMP[0], finite(p.change_7d, 0)));
  const growthFactor = 10 ** (model.growth_coef * (growthPct / 100));
  const ageForModel = age ?? UNKNOWN_AGE_DAYS;
  const ageFactor = 10 ** (model.age_coef * Math.log10(ageForModel + 1));
  const implied = Math.max(1, Math.round(base * growthFactor * ageFactor));
  return { implied, base, growth_pct: growthPct, growth_factor: growthFactor, age_factor: ageFactor, age };
}

/** The token-odds fit: logistic weights, training accuracy, and what it saw. */
export interface OddsModel {
  intercept: number;
  tvl_coef: number;
  age_coef: number;
  train_n: number;
  accuracy: number;
  base_rate: number;
}

function sigmoid(x: number): number {
  const c = Math.max(-30, Math.min(30, x));
  return 1 / (1 + Math.exp(-c));
}

/** Features for the odds fit: [1, log10 TVL, age in years]. */
function oddsFeatures(p: SnapshotProtocol, asOf: string): number[] {
  const age = ageDays(asOf, p.listed_at) ?? UNKNOWN_AGE_DAYS;
  return [1, Math.log10(Math.max(1, p.tvl_usd)), age / 365];
}

/**
 * Fit the odds model on every protocol: 1 when it records a token (a market cap,
 * a CoinGecko id or a symbol), 0 when it records none. Batch gradient descent
 * with fixed steps, so the run is reproducible to the last digit.
 */
export function fitOddsModel(snapshot: Snapshot): OddsModel {
  const rows = snapshot.protocols;
  const hasToken = (p: SnapshotProtocol) => !(p.mcap_usd === null && p.gecko_id === null && p.symbol === null);
  const w = [0, 0, 0];
  for (let step = 0; step < ODDS_STEPS; step++) {
    const grad = [0, 0, 0];
    for (const p of rows) {
      const x = oddsFeatures(p, snapshot.as_of);
      const err = sigmoid(w[0]! * x[0]! + w[1]! * x[1]! + w[2]! * x[2]!) - (hasToken(p) ? 1 : 0);
      for (let j = 0; j < 3; j++) grad[j]! += err * x[j]!;
    }
    for (let j = 0; j < 3; j++) w[j]! -= (ODDS_RATE * grad[j]!) / rows.length;
  }
  let correct = 0;
  let tokens = 0;
  for (const p of rows) {
    const x = oddsFeatures(p, snapshot.as_of);
    const pred = sigmoid(w[0]! * x[0]! + w[1]! * x[1]! + w[2]! * x[2]!) >= 0.5;
    if (pred === hasToken(p)) correct++;
    if (hasToken(p)) tokens++;
  }
  return {
    intercept: w[0]!,
    tvl_coef: w[1]!,
    age_coef: w[2]!,
    train_n: rows.length,
    accuracy: correct / rows.length,
    base_rate: tokens / rows.length,
  };
}

/** A protocol's token odds under the fitted odds model, 0..1. */
export function tokenOdds(p: SnapshotProtocol, asOf: string, model: OddsModel): number {
  const x = oddsFeatures(p, asOf);
  return sigmoid(model.intercept * x[0]! + model.tvl_coef * x[1]! + model.age_coef * x[2]!);
}

/**
 * The share of the protocol's peers that record a token: protocols within half
 * a decade of TVL and a year of age (or with an unknown listing date when this
 * one has none). The peers' own record, counted in-session.
 */
export function peerTokenRate(p: SnapshotProtocol, snapshot: Snapshot): number | null {
  const age = ageDays(snapshot.as_of, p.listed_at);
  const peers = snapshot.protocols.filter((q) => {
    if (Math.abs(Math.log10(Math.max(1, q.tvl_usd)) - Math.log10(Math.max(1, p.tvl_usd))) > 0.5) return false;
    const qa = ageDays(snapshot.as_of, q.listed_at);
    if (age === null || qa === null) return age === null && qa === null;
    return Math.abs(qa - age) <= 365;
  });
  if (peers.length < 5) return null;
  const withToken = peers.filter((q) => !(q.mcap_usd === null && q.gecko_id === null && q.symbol === null)).length;
  return withToken / peers.length;
}

/** Whether a protocol records no token at all. */
export function isPreToken(p: SnapshotProtocol): boolean {
  return p.mcap_usd === null && p.gecko_id === null && p.symbol === null;
}

/** DefiLlama's version-marker rule: a name ending in a release is a pool of another protocol. */
const VERSIONED = /\s(V\d+(\.\d+)?|v\d+(\.\d+)?|\d+\.\d+)$/;
const EXCHANGE_NAMES = ['binance', 'coinbase', 'bybit', 'kraken', 'bitget', 'okx', 'bitfinex', 'gemini'];
const WRAPPED_WORDS = new Set(['wrapped', 'staked', 'staking']);
const EXCLUDED_CATEGORIES = new Set(['CEX', 'Bridge', 'Canonical Bridge', 'Liquid Staking', 'Liquid Restaking', 'Restaked BTC']);

/**
 * Whether a protocol is one the board may rank: pre-token, and not an exchange,
 * a bridge, a liquid-staking product, a versioned pool, a wrapped or staked
 * product, or one named for an exchange. The rule is the snapshot's own
 * watchlist rule, applied to every protocol — no name is ever listed by hand.
 */
export function isRankable(p: SnapshotProtocol): boolean {
  if (!isPreToken(p)) return false;
  if (p.category !== null && EXCLUDED_CATEGORIES.has(p.category)) return false;
  if (VERSIONED.test(p.name)) return false;
  const words = p.name.toLowerCase().split(/[^a-z]+/).filter(Boolean);
  if (words.some((w) => WRAPPED_WORDS.has(w))) return false;
  const lower = p.name.toLowerCase();
  if (EXCHANGE_NAMES.some((e) => lower.startsWith(e))) return false;
  return true;
}

/** One farm step: the action, what it costs, and how long it takes. */
export interface FarmStep {
  text: string;
  cost: string;
  time: string;
}

/** Capital for one farm position, from the protocol's own TVL. */
function capitalFor(p: SnapshotProtocol): number {
  if (p.tvl_usd >= 1_000_000_000) return 500;
  if (p.tvl_usd >= 250_000_000) return 250;
  if (p.tvl_usd >= 50_000_000) return 100;
  return 50;
}

/** Hold length in days, from the protocol's age: younger records get a longer window. */
function holdDaysFor(age: number | null): number {
  if (age === null) return 60;
  if (age < 180) return 90;
  if (age < 365) return 60;
  return 45;
}

/** The category's core action, in words a farmer can follow. */
function coreAction(p: SnapshotProtocol, capital: number, chain: string): string {
  const c = (p.category ?? '').toLowerCase();
  const name = p.name;
  if (c.includes('lend') || c.includes('cdp')) {
    return `Lend $${capital} of USDC into ${name} on ${chain}, borrow a third of it in the paired asset, and repay the borrow a week later so the position shows both sides.`;
  }
  if (c.includes('dex')) {
    return `Add $${capital} to ${name}'s deepest pool on ${chain} as a two-sided position and keep it in range for the whole window.`;
  }
  if (c.includes('yield aggregator') || c.includes('yield')) {
    return `Deposit $${capital} into ${name}'s highest-TVL vault on ${chain} and leave the receipt token sitting in the wallet.`;
  }
  if (c.includes('curator') || c.includes('allocator')) {
    return `Allocate $${capital} to a ${name} curator vault on ${chain} and keep the vault shares for the full window.`;
  }
  if (c.includes('derivative') || c.includes('perpetual') || c.includes('options')) {
    return `Post $${capital} of USDC as collateral on ${name}, open one small hedged position, and close it after a week.`;
  }
  if (c.includes('rwa') || c.includes('real world')) {
    return `Mint $${capital} of ${name}'s tokenised asset on ${chain} and hold the receipt for the full window.`;
  }
  if (c.includes('stablecoin')) {
    return `Mint $${capital} of ${name}'s stable asset against collateral on ${chain} and hold it for the full window.`;
  }
  if (c.includes('prediction')) {
    return `Fund $${capital} on ${name} and take one small position in a market that settles after the window ends.`;
  }
  if (c.includes('bridge')) {
    return `Bridge $${capital} of USDC into ${chain} through ${name}, then use the funds inside ${name}'s own app instead of bridging straight back.`;
  }
  if (c.includes('restak') || c.includes('liquid staking')) {
    return `Stake $${capital} of the chain's staking asset through ${name} and keep the receipt token in the wallet.`;
  }
  if (c.includes('insurance')) {
    return `Buy $${capital} of cover from ${name} on ${chain} and keep the policy open for the full window.`;
  }
  if (c.includes('synthetic')) {
    return `Mint $${capital} of ${name}'s synthetic asset on ${chain} and hold it for the full window.`;
  }
  return `Deposit $${capital} of USDC into ${name} on ${chain} and keep the position open for the full window.`;
}

/** A second, different touchpoint, so the record shows more than one action. */
function secondAction(p: SnapshotProtocol, capital: number, chain: string): string {
  const c = (p.category ?? '').toLowerCase();
  const name = p.name;
  if (c.includes('lend') || c.includes('cdp')) {
    return `Make one borrow and one repayment on ${name} in separate weeks, so the record shows activity on both sides of the market.`;
  }
  if (c.includes('dex')) {
    return `Swap a small amount through ${name} on ${chain} in a different week from the deposit, so the record shows a trade as well as liquidity.`;
  }
  if (c.includes('yield') || c.includes('curator') || c.includes('allocator')) {
    return `Move a quarter of the position into a second ${name} vault on ${chain} and keep both receipts.`;
  }
  if (c.includes('derivative') || c.includes('perpetual') || c.includes('options')) {
    return `Place one more small trade on ${name} in a later week, on the opposite side of the first, and close it the same day.`;
  }
  if (c.includes('rwa') || c.includes('stablecoin') || c.includes('synthetic')) {
    return `Top the position up once with $${Math.max(10, Math.round(capital / 5))} and record the new receipt.`;
  }
  return `Use ${name} a second time on ${chain} in a later week — a swap, a vote or a deposit — and keep the receipt.`;
}

/**
 * A protocol's farm plan: six steps, each an action with a cost and a time,
 * derived from the protocol's own record (category, chains, TVL, age).
 */
export function farmSteps(p: SnapshotProtocol, age: number | null): FarmStep[] {
  const chain = p.chains.length > 0 ? p.chains[0]! : 'its main chain';
  const capital = capitalFor(p);
  const hold = holdDaysFor(age);
  const gas = capital >= 250 ? 8 : 4;
  return [
    {
      text: 'Open a fresh wallet that holds only the funds you plan to farm, write its seed phrase on paper, and keep it offline.',
      cost: 'under $3 of gas for the first transaction',
      time: '5 minutes',
    },
    {
      text: coreAction(p, capital, chain),
      cost: `$${capital} of capital and about $${gas} of gas`,
      time: '20 minutes to set up',
    },
    {
      text: 'Do one qualifying action each week — a deposit, a borrow, a swap or a vote — and keep the receipts in the wallet.',
      cost: 'about $2 of gas a week',
      time: '10 minutes a week',
    },
    {
      text: secondAction(p, capital, chain),
      cost: `about $${gas} of gas`,
      time: '15 minutes',
    },
    {
      text: `Hold the position for at least ${hold} days, so the activity is counted in more than one snapshot, and check the protocol's own points page once a month.`,
      cost: `the $${capital} stays in the position`,
      time: `${hold} days`,
    },
    {
      text: 'Before you withdraw, open the protocol’s own points or rewards page from the link it publishes itself, claim only there, and write the wallet, the dates and every transaction in a farm log.',
      cost: 'no fee to check; never pay to claim',
      time: '10 minutes',
    },
  ];
}

/** A step as one string: its action, then its cost and time, inside the gate's limits. */
export function stepText(step: FarmStep): string {
  let s = `${step.text} Cost: ${step.cost}. Time: ${step.time}.`;
  if (s.length > 600) s = `${s.slice(0, 596)}...`;
  if (s.length < 20) s = `${s} Hold the position and check the protocol's own page.`;
  return s;
}

/** One row of board.json: the ranked board's row. */
export interface BoardRow {
  rank: number;
  slug: string;
  name: string;
  category: string | null;
  chains: string[];
  tvl_usd: number;
  change_7d: number | null;
  mcap_usd: number | null;
  listed_at: string | null;
  gecko_id: string | null;
  symbol: string | null;
  token_status: 'pre-token';
  age_days: number | null;
  implied_value_usd: number;
  token_odds: number;
  peer_token_rate: number | null;
  model: {
    base_value_usd: number;
    growth_pct: number;
    growth_factor: number;
    age_factor: number;
    age_days: number | null;
  };
  farm_steps: string[];
}

/** The dashboard's compact view of one row. */
export interface RadarRow {
  rank: number;
  slug: string;
  name: string;
  category: string | null;
  chains: string[];
  tvl_usd: number;
  change_7d: number | null;
  age_days: number | null;
  implied_value_usd: number;
  token_odds: number;
  peer_token_rate: number | null;
  watchlist: boolean;
  base_value_usd: number;
  growth_factor: number;
  age_factor: number;
  farm_capital_usd: number;
  farm_hold_days: number;
  farm_steps: string[];
}

/** A live-token protocol: it already trades, so the board shows the market's own value. */
export interface LiveRow {
  slug: string;
  name: string;
  category: string | null;
  chains: string[];
  tvl_usd: number;
  mcap_usd: number | null;
  change_7d: number | null;
}

/** Data-quality notes the dashboard's integrity strip reports. */
export interface Integrity {
  protocols: number;
  watchlist_size: number;
  pre_token: number;
  live_token: number;
  rankable: number;
  change_7d_missing: number;
  listed_at_missing: number;
  mcap_sentinel: number;
  live_no_mcap: number;
}

/** Everything the dashboard needs: the board, the live set, and the models it runs. */
export interface RadarData {
  as_of: string;
  source: string;
  floor_usd: number;
  model_version: string;
  value_model: ValueModel;
  odds_model: OddsModel;
  integrity: Integrity;
  watchlist_size: number;
  board_size: number;
  live_size: number;
  rows: RadarRow[];
  live: LiveRow[];
}

/** The headline figures: how many watchlist slugs, how many rows, how many live. */
export interface BoardSummary {
  watchlist_size: number;
  board_size: number;
  live_size: number;
}

const round4 = (n: number): number => Math.round(n * 1e4) / 1e4;

/** The protocols the board ranks, strongest first, with ranks 1..n. */
export function buildBoard(snapshot: Snapshot, valueModel: ValueModel, oddsModel: OddsModel): BoardRow[] {
  const index = new Map(snapshot.protocols.map((p) => [p.slug, p]));
  const chosen = new Map<string, SnapshotProtocol>();
  // The watchlist is the floor: every slug it names, even one the snapshot no
  // longer carries (it cannot, but coverage is the gate's row and is never
  // gambled on a missing record).
  for (const slug of snapshot.watchlist) {
    const p = index.get(slug);
    if (p !== undefined) chosen.set(slug, p);
  }
  // The early radar: every other rankable pre-token protocol, not only the ones
  // above the floor. A chosen protocol stays chosen.
  for (const p of snapshot.protocols) {
    if (!chosen.has(p.slug) && isRankable(p)) chosen.set(p.slug, p);
  }
  const scored = [...chosen.values()].map((p) => {
    const v = impliedValue(p, snapshot.as_of, valueModel);
    return { p, v, odds: tokenOdds(p, snapshot.as_of, oddsModel), peer: peerTokenRate(p, snapshot) };
  });
  scored.sort((a, b) => b.v.implied - a.v.implied || (a.p.slug < b.p.slug ? -1 : a.p.slug > b.p.slug ? 1 : 0));
  return scored.map((s, i) => ({
    rank: i + 1,
    slug: s.p.slug,
    name: s.p.name,
    category: s.p.category,
    chains: s.p.chains,
    tvl_usd: s.p.tvl_usd,
    change_7d: s.p.change_7d,
    mcap_usd: s.p.mcap_usd,
    listed_at: s.p.listed_at,
    gecko_id: s.p.gecko_id,
    symbol: s.p.symbol,
    token_status: 'pre-token' as const,
    age_days: s.v.age,
    implied_value_usd: s.v.implied,
    token_odds: round4(s.odds),
    peer_token_rate: s.peer === null ? null : round4(s.peer),
    model: {
      base_value_usd: Math.round(s.v.base),
      growth_pct: s.v.growth_pct,
      growth_factor: round4(s.v.growth_factor),
      age_factor: round4(s.v.age_factor),
      age_days: s.v.age,
    },
    farm_steps: farmSteps(s.p, s.v.age).map(stepText),
  }));
}

/** The live-token protocols, by market cap, for the dashboard's Live view. */
export function liveRows(snapshot: Snapshot): LiveRow[] {
  return snapshot.protocols
    .filter((p) => !isPreToken(p) && p.category !== 'CEX')
    .sort((a, b) => (b.mcap_usd ?? 0) - (a.mcap_usd ?? 0) || b.tvl_usd - a.tvl_usd || (a.slug < b.slug ? -1 : 1))
    .slice(0, LIVE_ROWS)
    .map((p) => ({
      slug: p.slug,
      name: p.name,
      category: p.category,
      chains: p.chains,
      tvl_usd: p.tvl_usd,
      mcap_usd: p.mcap_usd,
      change_7d: p.change_7d,
    }));
}

/** A board row's compact form for data.js. */
export function radarRow(row: BoardRow, p: SnapshotProtocol, watchlist: boolean): RadarRow {
  return {
    rank: row.rank,
    slug: row.slug,
    name: row.name,
    category: row.category,
    chains: row.chains,
    tvl_usd: row.tvl_usd,
    change_7d: row.change_7d,
    age_days: row.age_days,
    implied_value_usd: row.implied_value_usd,
    token_odds: row.token_odds,
    peer_token_rate: row.peer_token_rate,
    watchlist,
    base_value_usd: row.model.base_value_usd,
    growth_factor: row.model.growth_factor,
    age_factor: row.model.age_factor,
    farm_capital_usd: capitalFor(p),
    farm_hold_days: holdDaysFor(row.age_days),
    farm_steps: row.farm_steps,
  };
}

/** Everything the dashboard renders, from the snapshot. */
export function buildRadar(snapshot: Snapshot): { board: BoardRow[]; radar: RadarData } {
  const valueModel = fitValueModel(snapshot);
  const oddsModel = fitOddsModel(snapshot);
  const board = buildBoard(snapshot, valueModel, oddsModel);
  const live = liveRows(snapshot);
  const index = new Map(snapshot.protocols.map((p) => [p.slug, p]));
  const integrity: Integrity = {
    protocols: snapshot.protocols.length,
    watchlist_size: snapshot.watchlist.length,
    pre_token: snapshot.protocols.filter(isPreToken).length,
    live_token: snapshot.protocols.filter((p) => !isPreToken(p)).length,
    rankable: snapshot.protocols.filter(isRankable).length,
    change_7d_missing: snapshot.protocols.filter((p) => p.change_7d === null).length,
    listed_at_missing: snapshot.protocols.filter((p) => p.listed_at === null).length,
    mcap_sentinel: snapshot.protocols.filter((p) => p.mcap_usd !== null && p.mcap_usd <= 0).length,
    live_no_mcap: snapshot.protocols.filter((p) => !isPreToken(p) && p.mcap_usd === null).length,
  };
  const radar: RadarData = {
    as_of: snapshot.as_of,
    source: snapshot.source,
    floor_usd: snapshot.floor_usd,
    model_version: 'radar-2',
    value_model: valueModel,
    odds_model: oddsModel,
    integrity,
    watchlist_size: snapshot.watchlist.length,
    board_size: board.length,
    live_size: live.length,
    rows: board.map((r) => radarRow(r, index.get(r.slug)!, snapshot.watchlist.includes(r.slug))),
    live,
  };
  return { board, radar };
}

/** The snapshot out of a file's text, refused unless it is the shape the model scores. */
export function parseSnapshot(text: string): Snapshot {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new SnapshotError('snapshot.json is not JSON');
  }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw new SnapshotError('snapshot.json is not a JSON object');
  const o = raw as Record<string, unknown>;
  if (typeof o.as_of !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(o.as_of)) throw new SnapshotError('snapshot.json has no as_of date');
  if (typeof o.source !== 'string') throw new SnapshotError('snapshot.json has no source');
  if (typeof o.floor_usd !== 'number' || !Number.isSafeInteger(o.floor_usd) || o.floor_usd <= 0) throw new SnapshotError('snapshot.json has no floor_usd');
  if (!Array.isArray(o.protocols)) throw new SnapshotError('snapshot.json has no protocols array');
  if (!Array.isArray(o.watchlist) || o.watchlist.some((s) => typeof s !== 'string')) throw new SnapshotError('snapshot.json has no watchlist of slugs');
  const protocols = o.protocols.map((v, i) => {
    if (typeof v !== 'object' || v === null || Array.isArray(v)) throw new SnapshotError(`snapshot.json's protocol ${i} is not an object`);
    const p = v as Record<string, unknown>;
    if (typeof p.slug !== 'string' || typeof p.name !== 'string' || typeof p.tvl_usd !== 'number' || !Number.isFinite(p.tvl_usd)) {
      throw new SnapshotError(`snapshot.json's protocol ${i} lacks a slug, a name or a TVL`);
    }
    return {
      slug: p.slug,
      name: p.name,
      category: typeof p.category === 'string' ? p.category : null,
      chains: Array.isArray(p.chains) ? p.chains.filter((c): c is string => typeof c === 'string') : [],
      tvl_usd: p.tvl_usd,
      change_7d: typeof p.change_7d === 'number' && Number.isFinite(p.change_7d) ? p.change_7d : null,
      mcap_usd: typeof p.mcap_usd === 'number' && Number.isFinite(p.mcap_usd) ? p.mcap_usd : null,
      listed_at: typeof p.listed_at === 'string' ? p.listed_at : null,
      gecko_id: typeof p.gecko_id === 'string' ? p.gecko_id : null,
      symbol: typeof p.symbol === 'string' ? p.symbol : null,
    };
  });
  return {
    as_of: o.as_of,
    source: o.source,
    floor_usd: o.floor_usd,
    protocols,
    watchlist: o.watchlist as string[],
  };
}

/** Why a board is not one the gate will take, or null. */
export function boardIssue(board: BoardRow[], snapshot: Snapshot): string | null {
  const slugs = new Set(board.map((r) => r.slug));
  const missing = snapshot.watchlist.filter((s) => !slugs.has(s));
  if (missing.length > 0) return `the board misses ${missing.length} watchlist slug${missing.length === 1 ? '' : 's'}: ${missing.slice(0, 5).join(', ')}`;
  const ranks = board.map((r) => r.rank).sort((a, b) => a - b);
  for (let i = 0; i < ranks.length; i++) if (ranks[i] !== i + 1) return `rank ${i + 1} is ${ranks[i]}`;
  for (let i = 1; i < board.length; i++) if (board[i]!.implied_value_usd > board[i - 1]!.implied_value_usd) return `row ${i + 1} outranks row ${i} on implied value`;
  if (board.length >= 2 && board[0]!.implied_value_usd === board[board.length - 1]!.implied_value_usd) {
    return `all ${board.length} rows share the same implied value $${board[0]!.implied_value_usd}: a board that ranks nothing by value is not a ranking`;
  }
  for (const r of board) {
    const steps = r.farm_steps;
    if (steps.length < 3 || steps.length > 12) return `${r.slug} has ${steps.length} farm steps`;
    for (const s of steps) if (s.length < 20 || s.length > 600) return `${r.slug} has a farm step of ${s.length} characters`;
    if (!Number.isSafeInteger(r.implied_value_usd) || r.implied_value_usd <= 0) return `${r.slug} has implied value ${r.implied_value_usd}`;
  }
  return null;
}

/** A compact data.js: the dashboard's whole dataset as one script, no fetch and no network. */
export function dataScript(radar: RadarData): string {
  return `window.RADAR=${JSON.stringify(radar)};\n`;
}
