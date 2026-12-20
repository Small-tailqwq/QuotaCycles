import type { CycleReport } from '../shared/cycleReport';
import type { ProviderQuotaSnapshot } from '../shared/quotaTypes';
import type { WindowStats } from './usageWindows';

export function updateReport(history: CycleReport[], q: ProviderQuotaSnapshot,
  stats: Record<string, WindowStats>, partial: boolean, now: number): CycleReport[] {
  let rows = history;
  for (const e of q.entries) {
    if (e.state !== 'limited' || !e.usageBinding || !e.durationMs || !e.resetsAt ||
        e.provisional || e.resetsAt <= now || !e.period) continue;
    const reset = e.resetsAt;
    const same = (r: CycleReport) => r.key === e.key && Math.abs(r.reset-reset) <= 10000;
    const prior = rows.find(same);
    const window = stats[e.key];
    if (!window) continue;
    const models = (window?.cycleModels ?? []).map(m=>({...m})).sort((a,b)=>b.tokens-a.tokens);
    const cost = models.reduce((sum,m)=>sum+m.cost,0);
    const start = reset - e.durationMs;
    if (prior && prior.asOf > q.capturedAt && q.source==='cache') continue;
    if (q.capturedAt < start || rows.some(r=>r.key===e.key && r.reset>reset+10000)) continue;
    const label = q.provider==='antigravity' ? 'Antigravity · '+e.target.label.replace(/ models$/i,'') : e.target.label;
    const current:CycleReport = { key:e.key,label,start,reset,end:reset,pct:e.usedPct,
      ...(q.provider==='codex'?{plan:q.planName||prior?.plan}:{}),
      asOf:q.capturedAt,models,source:'live',partial,
      full:e.estimatedFullUSD !== undefined ? e.estimatedFullUSD :
        e.usedPct>=5 && cost>0 ? cost*100/e.usedPct : null };
    rows = [current,...rows.filter(r=>!same(r)).map(r=>
      r.key===e.key && r.start<start && r.end>start ? {...r,end:start} : r)];
  }
  const counts = new Map<string,number>();
  return [...rows].sort((a,b)=>b.start-a.start).filter(r=>{
    const count=(counts.get(r.key)??0)+1;
    counts.set(r.key,count);
    return count<=52;
  });
}
