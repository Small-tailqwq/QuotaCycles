import type {CycleModel} from './cycleReport';

// Standard credits per million tokens. https://help.openai.com/en/articles/12642688
// Inputs are already split by the Codex extractor. Output includes reasoning.
const rates: Record<string, [number, number, number]> = {
  'gpt-6.3-astra':[200,10,1000], 'gpt-6.2-astra':[200,10,1000],
  'gpt-6.2-sol':[50,2.5,250], 'gpt-6.1-sol':[50,2.5,250],
  'gpt-6.1-terra':[25,1.25,125], 'gpt-6-astra':[250,25,1250],
  'gpt-6-sol':[50,5,250], 'gpt-6-luna':[2.5,0.25,12.5],
  'gpt-5.6-sol':[125,12.5,750], 'gpt-5.6-terra':[50,5,300],
  'gpt-5.6-luna':[5,0.5,30], 'gpt-5.3-codex':[43.75,4.375,350],
};
type Counts = {inputTokens:number; cacheReadTokens:number; outputTokens:number};
export function addCodexCounts(m: CycleModel, v: Counts) {
  m.input=(m.input??0)+v.inputTokens;
  m.cached=(m.cached??0)+v.cacheReadTokens;
  m.output=(m.output??0)+v.outputTokens;
}
export function creditIssue(m: CycleModel) {
  if (![m.input, m.cached, m.output].every(n => n != null && Number.isFinite(n) && n >= 0)) {
    return 'missing-counts';
  }
  return Array.isArray(rates[m.model.trim().toLowerCase()]) ? null : 'missing-rate';
}

export function modelCredits(m: CycleModel) {
  const model = m.model.trim().toLowerCase();
  const price = rates[model];
  if(!Array.isArray(price) || m.input==null || m.cached==null || m.output==null || ![m.input,m.cached,m.output].every(n=>Number.isFinite(n)&&n>=0)) return null;
  // Personal included allowance only. Purchased credits can have different promotions.
  let multiplier = 1;
  if (m.speed === 'Fast' && !m.business) multiplier = 2;
  if (m.speed === 'Ultrafast') {
    if (m.business) return null;
    if (model === 'gpt-6.2-astra' || model === 'gpt-6.2-sol') multiplier = 6;
    else if (model === 'gpt-6-astra' || model === 'gpt-6.1-sol') multiplier = 8;
    else return null;
  }
  const cache=m.cached*price[1]*multiplier/1e6;
  return {cache, multiplier, used:(m.input*price[0]+m.cached*price[1]+m.output*price[2])*multiplier/1e6};
}
export function creditSummary(models: CycleModel[], pct: number, eligible = true) {
  const skipped: {model: string; issue: NonNullable<ReturnType<typeof creditIssue>>}[] = [];
  let used = 0, cache = 0, cachedTokens = 0;
  for (const m of models) {
    const value = modelCredits(m);
    if (!value) {
      skipped.push({ model: m.model, issue: creditIssue(m) ?? 'missing-rate' });
      continue;
    }
    used += value.used;
    cache += value.cache;
    cachedTokens += m.cached ?? 0;
  }
  if (skipped.length === models.length) return null;
  // Auto-review has no published rate in this table. Do not invent a zero
  // price. A projection from the other models is explicitly approximate.
  const blocked = skipped.some(s =>
    s.issue !== 'missing-rate' || !/^(codex-auto-review|autoreview|gpt-[a-z0-9.-]+-autoreview)$/i.test(s.model.trim()));
  const full = !blocked && eligible && pct >= 5 && pct <= 100 && used > 0 ? used * 100 / pct : null;
  return {
    used, cache, cachedTokens, skipped, blocked, full,
    approximate: skipped.length > 0 && full != null,
    share: used > 0 ? cache * 100 / used : null,
    remaining: full == null ? null : Math.max(0, full - used),
  };
}
