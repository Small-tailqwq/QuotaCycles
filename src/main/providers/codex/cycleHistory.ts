import type { CycleModel, CycleReport } from '../../../shared/cycleReport';
import type { UsageEntry } from '../../usageIndex/types';

const WEEK = 7 * 86_400_000;
const KEY = 'codex.account.7d';
// Repeated samples of the same historical reset may drift by several minutes.
// This tolerance is only used in replay, not to change a live quota reset.
const RESET_DRIFT = 10 * 60_000;

interface Sample {
  reset: number;
  first: number;
  firstPct: number;
  last: number;
  pct: number;
  peak: number;
  count: number;
  plan?: string;
}

interface Bucket extends CycleModel {
  timestampMs: number;
  input: number;
  cached: number;
  output: number;
}

export interface CodexHistory {
  limits: Record<string, Sample>;
  usage: Record<string, Bucket>;
  projects?: readonly string[];
  external?: boolean;
}

export function newHistory(): CodexHistory {
  return { limits: {}, usage: {} };
}

export function observeWeek(history: CodexHistory, payload: Record<string, unknown>, time: number): void {
  const limits = payload.rate_limits as Record<string, unknown> | undefined;
  if (!limits || (limits.limit_id && limits.limit_id !== 'codex')) return;
  for (const key of ['primary', 'secondary']) {
    const w = limits[key] as Record<string, unknown> | undefined;
    if (w?.window_minutes !== 10080 || typeof w.resets_at !== 'number') continue;
    const reset = w.resets_at * 1000;
    const pct = w.used_percent;
    if (!Number.isFinite(reset) || time < reset - WEEK - RESET_DRIFT || time > reset + RESET_DRIFT
      || typeof pct !== 'number' || !Number.isFinite(pct) || pct < 0 || pct > 100) continue;
    const item = history.limits[reset] ??= {
      reset, first: time, firstPct: pct, last: time, pct, peak: pct, count: 0,
    };
    if (time < item.first) { item.first = time; item.firstPct = pct; }
    if (time >= item.last) { item.last = time; item.pct = pct; }
    if (typeof limits.plan_type === 'string') item.plan = limits.plan_type;
    item.peak = Math.max(item.peak, pct);
    item.count++;
  }
}

// Match the second precision of resets_at. Even two requests in the same
// minute may belong to different periods. Only local counters are retained.
type Metrics = Pick<UsageEntry, 'timestampMs'|'speed'|'model'|'inputTokens'|'cacheReadTokens'|'outputTokens'|'costUSD'>;

export function addHistoryUsage(history: CodexHistory, e: Metrics, sign: 1 | -1 = 1): void {
  const timestampMs = Math.floor(e.timestampMs / 1000) * 1000;
  const key = timestampMs + ':' + e.model + ':' + (e.speed ?? '');
  if (sign === -1 && !history.usage[key]) return;
  const row = history.usage[key] ??= {
    timestampMs, model: e.model, ...(e.speed ? {speed:e.speed} : {}),
    input: 0, cached: 0, output: 0, tokens: 0, cost: 0,
  };
  row.input += sign * e.inputTokens;
  row.cached += sign * e.cacheReadTokens;
  row.output += sign * e.outputTokens;
  row.tokens = row.input + row.cached + row.output;
  row.cost += sign * e.costUSD;
  if (row.tokens <= 0) delete history.usage[key];
}

// Applied by both stores after duplicate checks, using the same add/remove
// sets as the trend buckets. This also handles a later usage correction.
export function reviseHistory(
  payload: Record<string, unknown>, added: Iterable<UsageEntry>, removed: Iterable<UsageEntry>,
  projects?: readonly string[],
): Record<string, unknown> | undefined {
  const prior = payload.codexHistory as CodexHistory | undefined;
  if (!prior) return undefined;
  const history = structuredClone(prior);
  if (projects) history.projects = projects;
  for (const e of removed) addHistoryUsage(history, e, -1);
  for (const e of added) addHistoryUsage(history, e);
  return { ...payload, codexHistory: history };
}

function cluster(samples: Sample[], active?: number) {
  const groups: Sample[][] = [];
  for (const sample of samples.sort((a,b) => a.reset - b.reset)) {
    const last = groups[groups.length - 1];
    if (!last || sample.reset - last[0].reset > RESET_DRIFT) groups.push([sample]);
    else last.push(sample);
  }
  const result = groups.map(group => {
    const votes = new Map<number, number>();
    for (const s of group) votes.set(s.reset, (votes.get(s.reset) ?? 0) + s.count);
    let reset = [...votes].sort((a,b) => b[1] - a[1])[0][0];
    const first = group.reduce((a,b) => a.first <= b.first ? a : b);
    if (first.firstPct === 0 && Math.abs(first.reset - reset) <= 60_000) reset = Math.min(reset, first.reset);
    if (active && Math.abs(active - reset) <= RESET_DRIFT) reset = active;
    return { reset, group };
  });
  if (active && !result.some(r => r.reset === active)) result.push({ reset: active, group: [] });
  return result.sort((a,b) => a.reset - b.reset);
}

export function replayWeeks(
  previous: CycleReport[], histories: CodexHistory[], excluded: (projects: string[]) => boolean,
  now: number, active?: number, includeOpen = false,
): CycleReport[] {
  const weeks = cluster(histories.flatMap(h => Object.values(h.limits)), active);
  if (!weeks.length) return previous;
  const usage = histories.filter(h => !excluded([...(h.projects ?? [])]))
    .flatMap(h => Object.values(h.usage)).sort((a,b) => a.timestampMs - b.timestampMs);
  const live = previous.filter(r => r.key === KEY && r.source === 'live');
  const rows = [...live];
  let cursor = 0;
  for (const [index, {reset, group}] of weeks.entries()) {
    const start = reset - WEEK;
    const end = Math.min(reset, (weeks[index+1]?.reset ?? Infinity) - WEEK);
    if ((!includeOpen && (end > now || reset === active)) || !group.length ||
        live.some(r => Math.abs(r.reset - reset) <= RESET_DRIFT)) continue;
    const first = group.reduce((a,b) => a.first <= b.first ? a : b);
    const last = group.reduce((a,b) => a.last >= b.last ? a : b);
    const pct = last.pct;
    const dropped = group.some(s => s.peak > pct + 5);
    const partial = dropped || first.firstPct > 0 || first.first < start || last.last >= end ||
      first.first > start + 86_400_000;
    const byModel = new Map<string, CycleModel>();
    while (cursor < usage.length && usage[cursor].timestampMs < end) {
      const row = usage[cursor++];
      if (row.timestampMs < start) continue;
      const key = row.model + ':' + (row.speed ?? '');
      const m: CycleModel = byModel.get(key) ?? { model: row.model, tokens: 0, cost: 0 };
      if (row.speed) m.speed = row.speed;
      if (/team|business/i.test(last.plan ?? first.plan ?? '')) m.business = true;
      m.input = (m.input ?? 0) + row.input;
      m.cached = (m.cached ?? 0) + row.cached;
      m.output = (m.output ?? 0) + row.output;
      m.tokens += row.tokens;
      m.cost += row.cost;
      byModel.set(key, m);
    }
    if (!byModel.size) continue;
    const models = [...byModel.values()].sort((a,b) => b.tokens - a.tokens);
    const cost = models.reduce((sum,m) => sum + m.cost, 0);
    const full = !dropped && pct >= 5 && cost > 0 ? cost * 100 / pct : null;
    rows.push({
      key: KEY, label: 'Codex', source: 'replay', start, reset, end, asOf: last.last,
      plan: last.plan ?? first.plan, pct, partial, models, full,
    });
  }
  return [...previous.filter(r => r.key !== KEY), ...rows.sort((a,b) => b.start - a.start).slice(0,52)]
    .sort((a,b) => b.start - a.start);
}
