import {createHash} from 'node:crypto';
import type {ProviderQuotaSnapshot} from '../shared/quotaTypes';
type Point={t:number,r:number,p:number,c:number};
type Cycle={start?:number,first:Point,last:Point,kind:string,full:number|null};
export type Ledger=Record<string,Cycle[]>;
// Codex reports a fixed window end. A later reset can truncate the prior window.
export function sampleCodex(rows:Cycle[], x:Point, duration:number) {
  const start=x.r-duration;
  if(!(duration>0 && x.t>=start && x.t<x.r && x.p>=0 && x.p<=100 && x.c>=0))return;
  let a=rows[0];
  if(a && (x.t<a.last.t || x.r<a.last.r-10000))return;
  if(!a || Math.abs(x.r-a.last.r)>10000){
    const kind=!a?'周期起点':start<a.last.r?'提前重置':'到期重置';
    a={start,first:x,last:x,kind,full:null};
    rows.unshift(a);
    rows.splice(24);
  }
  a.start=start;
  a.last=x;
  a.full=x.p>=5 && x.c>0 ? x.c*100/x.p : null;
}

export function sample(rows:Cycle[],x:Point){
  let a=rows[0];
  if(a && x.t<a.last.t)return;
  const due=a && x.t>=a.last.r && x.r>a.last.r;
  const drop=a && a.last.p-x.p>=5;
  const moved=a && Math.abs(x.r-a.last.r)>120000;
  if(a && moved && x.r<a.last.r && x.t-a.first.t<300000 && rows.slice(1).some(b=>Math.abs(b.last.r-x.r)<120000))return;
  if(!a || due || drop || moved){
    const kind=!a?'首次采样':due?'到期重置':drop?'疑似提前重置':'窗口调整';
    a={first:x,last:x,kind,full:null};
    rows.unshift(a);rows.splice(24);
  }
  if(x.p<a.last.p || x.c+0.001<a.last.c)return;
  a.last=x;
  const dp=x.p-a.first.p, dc=x.c-a.first.c;
  if(dp>=5 && dc>0)a.full=dc*100/dp;
  else if(a.kind!=='疑似提前重置' && a.kind!=='窗口调整' && x.p>=5 && x.c>0)a.full=x.c*100/x.p;
}
const usd=(n:number)=>'$'+n.toFixed(2);
const date=(n:number)=>new Date(n).toLocaleString('zh-CN',{month:'numeric',day:'numeric',hour:'2-digit',minute:'2-digit',hour12:false});
export function annotate(book:Ledger,q:ProviderQuotaSnapshot,stats:Record<string,{costUSD:number}>,now:number,partial=false){
  // Never persist a partial scan as a historical measurement.
  if(partial) book=structuredClone(book);
  for(const e of q.entries){
    delete e.estimatedFullUSD;
    delete e.cycle;
    delete e.history;
    if(e.state!=='limited'||!e.resetsAt||e.resetsAt<=now||e.provisional||!e.usageBinding||!e.durationMs)continue;
    const id=createHash('sha256').update(JSON.stringify([q.provider,q.accountLabel,q.planName,e.key])).digest('hex');
    const rows=book[id]??=[];
    const t=q.capturedAt;
    const codex=q.provider==='codex';
    if(codex){
      for(const b of rows)if(b.start==null)b.start=b.last.r-e.durationMs;
    }
    if(q.source!=='cache' && t>0 && t<=now+60000 && (stats[e.key]||e.usedPct===0))
    {
      const point={t,r:e.resetsAt,p:e.usedPct,c:stats[e.key]?.costUSD??0};
      if(codex)sampleCodex(rows,point,e.durationMs);
      else sample(rows,point);
    }
    const a=rows[0];
    if(!a || Math.abs(a.last.r-e.resetsAt)>(codex?10000:120000))continue;
    e.estimatedFullUSD=a.full;
    const label=e.period==='7d'?'整周':'全期';
    e.cycle=a.full ? label+(partial?'暂估 ':' ≈ ')+usd(a.full)+' · 余 '+usd(a.full*(100-e.usedPct)/100) : '美元额度采样中';
    if(codex){
      const stamp=(n:number)=>new Date(n).toLocaleString('zh-CN',{hour12:false});
      e.history='本期 '+stamp(e.resetsAt-e.durationMs)+' 至 '+stamp(e.resetsAt)+
        '\n本机标准 API 等值 ÷ 已用比例，跨设备或日志缺失可能偏低。\n'+
        rows.map((b,i)=>stamp(b.start!)+' 至 '+stamp(i?Math.min(b.last.r,rows[i-1].start!):b.last.r)+
          ' · '+b.last.p+'% · '+(b.full?usd(b.full):'样本不足')).join('\n');
      continue;
    }
    if(a.kind==='疑似提前重置')e.cycle+=' · 疑似重置';
    e.history='标准 API 等值估算 · 下次重置 '+date(e.resetsAt)+'\n按本机费用与已用百分比变化估算，跨设备可能偏低。\n'+rows.map((b,i)=>b.kind+' '+(b.kind==='疑似提前重置' && rows[i+1]?date(rows[i+1].last.t)+' 至 ':'')+date(b.first.t)+' · '+b.last.p+'% · '+(b.full?usd(b.full):'样本不足')).join('\n');
  }
}
