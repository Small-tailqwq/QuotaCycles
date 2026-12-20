export type Interval = [number,number];
export interface SkyUsage {
  seconds: number;
  sessions: number;
  share: number | null;
  minutesPerWeek: number | null;
  state: 'ok'|'unavailable'|'ambiguous';
  covered: boolean;
}
export function skyDuration(seconds:number){
  const n=Math.round(seconds);
  return (n>=3600?Math.floor(n/3600)+' 小时 ':'')+Math.floor(n%3600/60)+' 分 '+n%60+' 秒';
}
export function adjustedPct(pct:number,sky?:SkyUsage){
  return pct-(sky?.share??0);
}
export function weeklyMinutes(plan:string){
  switch(plan.toLowerCase().replace(/[ $-]/g,'')){
    case 'prolite': case 'pro100': return 300;
    case 'pro200': return 600;
    case 'pro500': return 1500;
    default: return null;
  }
}
export function measureSky(intervals:Interval[],start:number,end:number,plan:string,state:SkyUsage['state']='ok'):SkyUsage {
  let seconds=0,sessions=0;
  for(const [a,b] of intervals){
    const length=Math.min(b,end)-Math.max(a,start);
    if(length>0){seconds+=length/1000;sessions++;}
  }
  const minutesPerWeek=weeklyMinutes(plan);
  const covered=intervals.some(([a,b])=>a<end && b>=start) || !!intervals.length && intervals[0][0]<=start;
  const share=minutesPerWeek && covered && state!=='ambiguous' ? seconds*100/(minutesPerWeek*60) : null;
  return {seconds,sessions,minutesPerWeek,state,covered,share};
}
