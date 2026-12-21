import React,{useState} from 'react';
import type {AccountEstimate} from '../../shared/accountEstimate';
import {useTheme} from '../ThemeContext';

export const amount=(n:number|null)=>n==null?'—':Math.round(n).toLocaleString('en-US')+' C';
export const date=(ms:number)=>new Date(ms).toLocaleDateString('zh-CN',{month:'numeric',day:'numeric'});
export const modelName=(id:string)=>id==='mixed'?'混合模型':id==='unpriced'?'费率不全':
  id.replace(/^gpt-([\d.]+)-(.)(.*)$/,(_,v,c,name)=>'GPT-'+v+' '+c.toUpperCase()+name);

type Point = AccountEstimate['weeks'][number];

function chartScale(values:number[]) {
  const min=Math.min(...values), max=Math.max(...values);
  const span=Math.max(max-min,max*.06,2);
  const unit=10**Math.floor(Math.log10(span/2));
  const step=unit*([1,1.5,2,2.5,3,4,5,6,8,10].find(n=>2*n*unit>=span)??10);
  const low=Math.max(0,Math.floor(min/step)*step);
  const high=Math.max(low+2*step,Math.ceil(max/step)*step);
  return {low,high,ticks:Array.from({length:Math.round((high-low)/step)+1},(_,i)=>low+i*step)};
}

const describe=(p:Point)=>date(p.start)+' · '+amount(p.estimate)+(p.active?' 暂估':'');

export default function AllowanceTrend({account}:{account:AccountEstimate}) {
  const C=useTheme();
  const [selected,select]=useState<number|null>(null);
  const [hover,preview]=useState<number|null>(null);
  const [focused,focus]=useState<number|null>(null);
  const points=account.weeks.filter(w=>w.estimate!=null).slice(0,12).reverse();
  if (!points.length) return <div>暂无可比较的周期，请查看下方样本。</div>;
  const active=points.find(p=>p.start===(hover??focused??selected))??points[points.length-1];
  const average=account.average;
  const values=points.map(p=>p.estimate!);
  if (average!=null) values.push(average);
  const {low,high,ticks}=chartScale(values);
  const left=52,right=312,top=12,bottom=86;
  const y=(v:number)=>top+(bottom-top)*(high-v)/(high-low);
  const dx=(right-left)/Math.max(points.length-1,1);
  const nodes=points.map((w,i)=>({w,x:points.length===1?(left+right)/2:left+dx*i,y:y(w.estimate!)}));
  const chosen=nodes.find(n=>n.w===active)!;
  const color=C.cacheR;
  const step=points.length<=6?1:Math.ceil((points.length-1)/5);
  return <div style={{marginTop:10}}>
    <div style={{display:'flex',gap:14,fontSize:10,alignItems:'center',color:C.textDim}}>
      <span><span style={{color}}>●</span> 每期周额</span>
      {points.some(w=>w.active) && <span><span style={{color}}>○</span> 本期暂估</span>}
      {average!=null && <span style={{display:'flex',alignItems:'center',gap:4}}>
        <span style={{width:14,borderTop:'2px dotted '+C.waiting}}/>当前均值
      </span>}
    </div>
    <svg viewBox="0 0 330 115" style={{width:'100%',display:'block',marginTop:3,userSelect:'none'}}
      role="group" aria-label="各期推算周额，单位 C" onMouseLeave={()=>preview(null)}>
      {ticks.map(n=><g key={n}>
        <text x="39" y={y(n)+3} textAnchor="end" fill={C.textDim} fontSize="9">{Math.round(n).toLocaleString('en-US')}</text>
        <line x1="45" x2="320" y1={y(n)} y2={y(n)} stroke={C.border}/>
      </g>)}
      {average!=null && <line x1="45" x2="320" y1={y(average)} y2={y(average)}
        stroke={C.waiting} opacity=".74" strokeWidth="1.15" strokeDasharray="1 4" strokeLinecap="round"/>}
      <line x1={chosen.x} x2={chosen.x} y1={chosen.y} y2={bottom+5} stroke={color} opacity=".4" strokeDasharray="2 3"/>
      {/* Draw all segments first, using exactly the coordinates of the markers above them. */}
      {nodes.slice(1).map((p,i)=>{
        const prev=nodes[i];
        const dashes=Math.max(1,Math.round(Math.hypot(p.x-prev.x,p.y-prev.y)/8));
        return <line key={p.w.start} x1={prev.x} y1={prev.y} x2={p.x} y2={p.y} stroke={color}
          strokeWidth="1.8" strokeLinecap="round" pathLength={8*dashes+4} strokeDasharray={p.w.active?'4 4':undefined}/>;
      })}
      {nodes.map(({w,x,y:py},i)=>{
        const current=active===w;
        const visible=current || (i%step===0 || i===nodes.length-1)
          && Math.abs(chosen.x-x)>34 && (i===nodes.length-1 || right-x>34);
        return <g key={w.start}>
          {current && <circle cx={x} cy={py} r="6.6" fill={C.bgRow} stroke={color} strokeWidth="1.3"/>}
          <circle cx={x} cy={py} r={current?3.6:3} stroke={color} strokeWidth="1.6" fill={w.active?C.bgRow:color}/>
          {visible && <text x={x} y="104" textAnchor="middle" fill={current?color:C.textDim}
            fontWeight={current?700:400} fontSize="9.5">{date(w.start)}</text>}
        </g>;
      })}
      {nodes.map(({w,x},i)=>{
        const start=i===0?43:x-dx/2, end=i===nodes.length-1?327:x+dx/2;
        return <rect key={w.start} role="button" tabIndex={0} aria-label={describe(w)}
          aria-pressed={w.start===(selected??points[points.length-1].start)}
          x={start} y="1" width={end-start} height="111" fill="transparent"
          style={{cursor:'pointer',outline:'none'}} onClick={()=>select(w.start)}
          onMouseEnter={()=>preview(w.start)} onFocus={()=>{preview(null);focus(w.start);}}
          onBlur={()=>focus(null)} onKeyDown={e=>{
            if(e.key==='Enter'||e.key===' '){e.preventDefault();select(w.start);}
            if(e.key==='ArrowLeft'||e.key==='ArrowRight'){
              e.preventDefault();
              const next=e.key==='ArrowLeft'?e.currentTarget.previousElementSibling:e.currentTarget.nextElementSibling;
              (next as SVGRectElement|null)?.focus?.();
            }
          }}/>;
      })}
    </svg>
    <div style={{background:C.bgCard,borderRadius:7,padding:'7px 10px',marginBottom:6}}>
      <div style={{display:'flex',alignItems:'baseline',justifyContent:'space-between',gap:5,flexWrap:'wrap'}}>
        <span style={{color:C.textDim}}>{date(active.start)}　<b style={{color:C.text,fontSize:13}}>{amount(active.estimate)}</b></span>
        <span>{active.active?'暂估指数':'额度指数'} <b style={{color,fontSize:13}}>{active.index==null?'待学习':active.index.toFixed(1)}</b></span>
      </div>
      {active.skyShare!=null && active.skyShare>0 && <div style={{color:C.textDim,fontSize:10}}>
        Skydive {Math.floor(active.skySeconds/60)} 分 {Math.floor(active.skySeconds%60)} 秒 · {active.pct}% − {active.skyShare.toFixed(2)}% = {active.netPct.toFixed(2)}%
      </div>}
      {active.skyShare==null && <div style={{color:C.textDim,fontSize:10}}>该期无可归属的 Skydive 记录，未扣除</div>}
      <div style={{color:C.textDim,fontSize:10}}>此前均值 {amount(active.prior)} · 模型占比 {active.share<1 && active.share>=.9995?'>99.9':(active.share*100).toFixed(1)}% · 已用 {active.pct}%</div>
    </div>
  </div>;
}
