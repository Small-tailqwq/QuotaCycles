import AccountEstimatePanel from './AccountEstimatePanel';
import {creditNote} from './creditNote';
import {adjustedPct,skyDuration} from '../../shared/skydive';
import {creditSummary, modelCredits, creditIssue} from '../../shared/codexCredits';
import React, {useState} from 'react';
import type {CycleReport} from '../../shared/cycleReport';
import {useTheme} from '../ThemeContext';
import {ChevronLeft, ChevronRight, ChevronDown} from 'lucide-react';

const money = (n:number) => '$'+n.toLocaleString('en-US',{minimumFractionDigits:2,maximumFractionDigits:2});
const count = (n:number) => n.toLocaleString('en-US');
function stamp(n:number) {
  const d=new Date(n);
  const pad=(v:number)=>String(v).padStart(2,'0');
  return d.getFullYear()+'/'+pad(d.getMonth()+1)+'/'+pad(d.getDate())+' '+pad(d.getHours())+':'+pad(d.getMinutes())+':'+pad(d.getSeconds());
}
function span(r:CycleReport) {
  return stamp(r.start).slice(2,-3)+' – '+stamp(r.end).slice(5,-3);
}
const period=(r:CycleReport)=>r.reset-r.start===604800000?'周':'5h';

export default function CycleDetails({data=[]}:{data?:CycleReport[]}) {
  const C=useTheme();
  const [open,setOpen]=useState(false);
  const [group,setGroup]=useState('codex.account.7d');
  const [chosen,choose]=useState<number|null>(null);
  const groups=[...new Map(data.map(r=>[r.key,r])).values()];
  const key=groups.some(g=>g.key===group)?group:groups[0]?.key;
  const rows=data.filter(r=>r.key===key).sort((a,b)=>b.start-a.start);
  const i=Math.max(0,rows.findIndex(r=>chosen!==null && Math.abs(r.reset-chosen)<=10000));
  const r=rows[i];
  const models=r?[...r.models].sort((a,b)=>b.tokens-a.tokens):[];
  const tokens=models.reduce((s,m)=>s+m.tokens,0);
  const cost=models.reduce((s,m)=>s+m.cost,0);
  const codex = !!r?.key.startsWith('codex.');
  const sky=r?.sky;
  const netPct=adjustedPct(r?.pct??0,sky);
  const cr = codex ? creditSummary(models,netPct,r.full!=null) : null;
  const original=codex?creditSummary(models,r.pct,r.originalFull!=null):null;
  const units = (v:number)=>v.toLocaleString('en-US',{minimumFractionDigits:2,maximumFractionDigits:2});
  const ctl:React.CSSProperties={background:C.bgRow,border:'1px solid '+C.border,color:C.text,borderRadius:5,
    fontSize:11,height:28,minWidth:0,cursor:'pointer',padding:'0 5px'};
  const line:React.CSSProperties={display:'grid',gridTemplateColumns:codex?'minmax(0,1fr) 96px 70px 75px':'minmax(0,1fr) 112px 80px',gap:6,alignItems:'center',padding:'6px 0'};
  return <div style={{borderBottom:'1px solid '+C.border}}>
    <button type="button" aria-expanded={open} onClick={()=>setOpen(!open)}
      style={{display:'flex',alignItems:'center',justifyContent:'space-between',width:'100%',padding:'7px 12px',
        background:C.bgRow,border:0,fontSize:11,fontWeight:600,color:C.textDim,cursor:'pointer'}}>
      <span>套餐配额</span><span style={{display:'flex',alignItems:'center',gap:3,color:C.accent}}>
        周期明细 <ChevronDown size={14} style={{transform:open?'rotate(180deg)':'none'}}/></span>
    </button>
    {open && (!r ? <div style={{padding:12,color:C.textMuted,fontSize:11}}>正在等待周期数据</div> :
      <div style={{padding:'10px 12px',color:C.textDim,fontSize:11,fontVariantNumeric:'tabular-nums'}}>
        <select aria-label="服务与额度窗口" value={key} onChange={e=>{setGroup(e.target.value);choose(null)}}
          style={{...ctl,width:'100%',marginBottom:6}}>
          {groups.map(g=><option key={g.key} value={g.key}>{g.label} · {period(g)}额度</option>)}
        </select>
        {key==='codex.account.7d' && <AccountEstimatePanel/>}
        <div style={{display:'flex',gap:5}}>
          <button aria-label="上一期" disabled={!rows[i+1]} onClick={()=>choose(rows[i+1].reset)} style={{...ctl,opacity:rows[i+1]?1:.3}}><ChevronLeft size={14}/></button>
          <select aria-label="选择周期" title={stamp(r.start)+' – '+stamp(r.end)} style={{...ctl,flex:1}} value={i}
            onChange={e=>choose(rows[Number(e.target.value)].reset)}>
            {rows.map((v,j)=><option key={v.reset} value={j}>{span(v)}{v.end<Date.now()?(v.end<v.reset?' · 提前重置':''):' · 本期'}</option>)}
          </select>
          <button aria-label="下一期" disabled={!i} onClick={()=>choose(rows[i-1].reset)} style={{...ctl,opacity:i?1:.3}}><ChevronRight size={14}/></button>
        </div>
        <div style={{display:'flex',justifyContent:'space-between',margin:'12px 0 5px',gap:6}}>
          <span>{sky?'共享已用':'已用'} {Number(r.pct.toFixed(2))}%</span>
          <b style={{color:C.accent}}>{period(r)==='周'?'整周':'全期'}{r.partial?'暂估':'估算'} {r.full?money(r.full):'样本不足'}{cr?.full!=null?' · '+(cr.approximate?'≈':'')+units(cr.full)+' Credits':''}</b>
        </div>
        <div style={{height:4,background:C.accentDim,borderRadius:4,overflow:'hidden'}}><div style={{width:r.pct+'%',height:4,background:C.accent}}/></div>
        {sky && <div style={{background:C.bgRow,borderRadius:6,padding:9,marginTop:9,lineHeight:1.7}}>
          <div style={{display:'flex',justifyContent:'space-between',gap:6,flexWrap:'wrap'}}>
            <b style={{color:C.text}}>Skydive · {sky.covered?skyDuration(sky.seconds):'暂无活动记录'}</b>
            <span>{sky.share!=null?'约占周额度 '+sky.share.toFixed(2)+'%':'未修正'}</span>
          </div>
          {sky.share!=null && <>
            <div>{sky.sessions} 段活动 · 按每周 {sky.minutesPerWeek} 分钟估算 · {netPct>=0?'扣除后 '+netPct.toFixed(2)+'%':'等待额度同步'}</div>
            {original?.full!=null && r.originalFull!=null && sky.seconds>0 && <div style={{fontSize:10}}>修正前 {money(r.originalFull)} · {original.approximate?'≈':''}{units(original.full)} Credits</div>}
          </>}
          <div style={{fontSize:10,color:C.textDim}}>{sky.state==='ambiguous'?'发现多个本地账户，暂停修正。':sky.state==='unavailable'?'本机记录暂不可用，仅保留已有样本。':!sky.covered?'本机记录未覆盖该期。':sky.minutesPerWeek==null?'该套餐不适用当前折算。':'按本机活动间隔估时，静默监听可能漏记。'}</div>
        </div>}
        {codex && <div style={{marginTop:9,color:C.textDim,fontSize:11}}>
          {!!cr?.skipped.length && <div style={{marginBottom:5,overflowWrap:'anywhere'}}>{creditNote(cr)}</div>}
          {cr ? <>
            <div style={{display:'flex',justifyContent:'space-between'}}>
              <span>缓存读取占 Credits{cr.skipped.length?' 小计':''}</span><b style={{color:C.accent}}>{cr.share==null?'—':cr.share.toFixed(2)+'%'}</b>
            </div>
            <div style={{display:'flex',justifyContent:'space-between',color:C.textDim,marginTop:3}}>
              <span>缓存 {count(cr.cachedTokens)} Token</span><span>{units(cr.cache)} / {units(cr.used)} Credits</span>
            </div>
          </> : '缺少模型费率或用量明细，无法折算 Credits'}
        </div>}
        <div style={{...line,color:C.textMuted,marginTop:5}}><span>模型</span><span style={{textAlign:'right'}}>Token</span><span style={{textAlign:'right'}}>{codex?'API 美元':'已用美元'}</span>{codex && <span style={{textAlign:'right'}}>Credits</span>}</div>
        {models.map(m=>{
          const credits = codex ? modelCredits(m) : null;
          return <div key={m.model+'-'+m.speed} style={{...line,borderTop:'1px solid '+C.border}}>
          <span style={{overflowWrap:'anywhere'}}>{m.model}
            {codex && <small style={{display:'block',color:C.textMuted}}>{m.speed ?? '速度未知'}{credits && ' · '+credits.multiplier+'×'}</small>}
          </span>
          <span style={{textAlign:'right'}}>{count(m.tokens)}</span>
          <span style={{textAlign:'right'}}>{money(m.cost)}</span>
          {codex && <span style={{textAlign:'right'}} title={m.cached==null?undefined:'缓存读取 '+count(m.cached)+' Token'}>{credits?units(credits.used):'未计入'}</span>}
        </div>})}
        <div style={{...line,color:C.text,fontWeight:700,borderTop:'1px solid '+C.border}}>
          <span>合计</span><span style={{textAlign:'right'}}>{count(tokens)}</span><span style={{textAlign:'right'}}>{money(cost)}</span>
          {codex && <span style={{textAlign:'right'}}>{cr?(cr.skipped.length?'小计 ':'')+units(cr.used):'—'}</span>}
        </div>
        <div style={{fontSize:10,color:C.textMuted,lineHeight:1.6}}>
          {r.partial?'记录不全 · ':''}{r.source==='replay'?'本机日志回放':'本机采样'} · {stamp(r.asOf)}<br/>
          {codex?'含缓存 Token。Credits 按套餐内费率和请求速度估算，速度未知按 Standard 计算。':'含缓存 Token，按标准 API 价格折算。'}有效用量达到 5% 后估算整期。
        </div>
      </div>)}
  </div>;
}
