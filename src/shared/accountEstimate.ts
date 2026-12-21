import {adjustedPct} from './skydive';
import {creditSummary, modelCredits} from './codexCredits';
import type {CycleReport} from './cycleReport';

const DAY = 86_400_000;
export function normalizePlan(plan = '') {
  const key = plan.toLowerCase().replace(/[ $._-]/g,'');
  return key === 'prolite' ? 'pro100' : key;
}

function percentile(sorted: number[], p: number) {
  const x = p * (sorted.length-1);
  const i = Math.floor(x);
  return sorted[i] + (sorted[Math.ceil(x)]-sorted[i]) * (x-i);
}

export const ASTRA = 'gpt-6.3-astra';
const WINDOW = 6;
const HORIZON = 90*DAY;

export function modelMix(r: CycleReport) {
  const byModel = new Map<string,number>();
  let total = 0;
  for (const row of r.models) {
    const price = modelCredits(row);
    if (!price) return {model:'unpriced',share:0};
    const id = row.model.trim().toLowerCase();
    total += price.used;
    byModel.set(id,(byModel.get(id) ?? 0)+price.used);
  }
  const [best] = [...byModel].sort((a,b)=>b[1]-a[1]);
  const share = total > 0 ? best[1]/total : 0;
  return {model:share>=.9 ? best[0] : 'mixed',share};
}

const mean = (values:number[]) => values.length>=2
  ? values.reduce((sum,value)=>sum+value,0)/values.length : null;

// Replay by reset, not polling frequency. Never let the selected observation
// affect its own comparison baseline. Each eligible closed period gets one vote.
export function estimatePlan(reports: CycleReport[], now: number, uncertain: Set<number> = new Set(),
  model = ASTRA) {
  const recent = reports.filter(r=>r.key==='codex.account.7d' && r.start<=now && r.end>=now-2*HORIZON)
    .sort((a,b)=>a.start-b.start);
  const seen = new Set<number>();
  const samples: {end:number; value:number; unknown:boolean}[] = [];
  const history = (at:number) => samples.filter(x=>x.end<=at && x.end>=at-HORIZON).slice(-WINDOW);
  const weeks = recent.flatMap(r=>{
    const mix = modelMix(r);
    if (mix.model!==model || seen.has(r.reset)) return [];
    seen.add(r.reset);
    const active = r.end>now;
    const skyShare = r.sky?.share ?? null;
    const netPct = adjustedPct(r.pct,r.sky);
    const credits = creditSummary(r.models,netPct,r.full!=null);
    const reason = uncertain.has(r.reset) ? '归属不明' : r.partial ? '记录不全'
      : !credits || credits.skipped.length ? '费率不全'
      : model==='mixed' ? '混合模型'
      : !(netPct>=30 && r.pct<=100) ? '消耗不足'
      : !credits.full ? '不可外推' : active ? '进行中' : '';
    const estimate = credits?.full ?? null;
    const unknownSpeed = r.models.some(m=>!m.speed && m.tokens>0);
    const at = Math.min(now,r.end);
    const prior = mean(history(at).map(x=>x.value));
    const comparable = !reason || reason==='进行中';
    const index = comparable && prior && estimate ? 100*estimate/prior : null;
    if (!reason && estimate) samples.push({end:r.end,value:estimate,unknown:unknownSpeed});
    const average = mean(history(at).map(x=>x.value));
    if (r.end<now-HORIZON) return [];
    return [{start:r.start,end:r.end,pct:r.pct,netPct,skyShare,skySeconds:r.sky?.seconds??0,used:credits?.used ?? null,
      estimate:comparable ? estimate : null,prior,average,index,share:mix.share,
      reason,active,unknownSpeed}];
  }).reverse();
  const learned=history(now);
  const values=learned.map(s=>s.value).sort((a,b)=>a-b);
  const median = values.length ? percentile(values,.5) : null;
  const optimistic = values.length>=3 ? percentile(values,.75) : null;
  return {weeks,model,average:mean(values),count:values.length,median,optimistic,
    volatile:median!=null && values.length>=2 && values[values.length-1]-values[0] > median*.25,
    unknownSpeed:learned.some(s=>s.unknown)};
}

export type AccountEstimate = ReturnType<typeof estimatePlan> & {
  label:string; current:boolean; plan:string;
};
export type AccountEstimates = {accounts:AccountEstimate[]; unknown:number; sources:number; asOf:number;
  profiles?:{id:string;owner:string|null;inferred:boolean;seconds:number;last:number}[];
  currentLabel?:string;
};
