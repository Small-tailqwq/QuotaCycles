import React,{useState,useEffect,useRef} from 'react';
import {useTheme} from '../ThemeContext';
import type {AccountEstimates} from '../../shared/accountEstimate';

import AllowanceTrend,{amount,date,modelName} from './AllowanceTrend';

const keyFor=(a:AccountEstimates['accounts'][number])=>[a.label,a.plan,a.model].join('|');

export default function AccountEstimatePanel({trend=false,initial}:{trend?:boolean;initial?:AccountEstimates}) {
  const C=useTheme();
  const [data,setData]=useState<AccountEstimates|null>(initial??null);
  const [status,setStatus]=useState('');
  const [selected,setSelected]=useState('');
  const [baseline,setBaseline]=useState('27000');
  const account=data?.accounts.find(a=>keyFor(a)===selected)??data?.accounts[0];
  const loading=status==='正在核对账号…';
  const seq=useRef(0);
  async function refresh() {
    const id=++seq.current;
    setStatus('正在核对账号…');
    try {
      const next=await window.wmt.getAccountEstimates();
      if(id!==seq.current) return;
      setData(next);
      setStatus(!next?'请等待 Codex 索引完成':next.accounts.length?'':'近期没有可归属的周期');
    } catch { if(id===seq.current){setData(null);setStatus('本机历史读取失败，请稍后重试');} }
  }
  async function bind(id:string, owner:string|null) {
    try {
      await window.wmt.bindSkyProfile(id,owner);
      await refresh();
    } catch { setStatus('账号发生变化，请刷新后重试'); }
  }
  useEffect(()=>{
    if(!trend || !data || initial) return;
    const timer=window.setInterval(()=>{
      if(document.visibilityState==='visible') void refresh();
    },300000);
    return ()=>window.clearInterval(timer);
  },[trend,initial,!!data]);
  const button:React.CSSProperties={border:'1px solid '+C.border,background:C.bgRow,color:C.accent,
    fontSize:11,borderRadius:5,padding:'4px 7px',cursor:'pointer'};
  const baselineValue=Number(baseline);
  const diff=account?.average!=null && account.plan==='pro100' && baselineValue>0 && Number.isFinite(baselineValue)
    ? (account.average/baselineValue-1)*100 : null;
  return <section style={{margin:trend?10:0,marginBottom:8,lineHeight:1.65,fontSize:11,color:C.textDim,fontVariantNumeric:"tabular-nums"}}>
    <div style={{display:'flex',alignItems:'center',justifyContent:'space-between',gap:8}}>
      <span>{trend?'Codex · 周额趋势':'周期明细汇总本机所有账号'}</span>
      {!initial && <button type="button" style={button} disabled={loading} onClick={refresh}>{data?'刷新':trend?'查看额度指数':'查看账号周额'}</button>}
    </div>
    {status && <div role="status">{status}</div>}
    {account && data && <div style={{padding:9,background:C.bgRow,borderRadius:6,marginTop:6}}>
      <div style={{display:'flex',gap:6}}>
        <select style={{...button,flex:1,minWidth:0,color:C.text}} aria-label="账号、套餐和模型" value={keyFor(account)}
          onChange={e=>setSelected(e.target.value)}>
          {data.accounts.map(a=><option key={keyFor(a)} value={keyFor(a)}>{a.current?'当前账号':'账号'} · {a.label} · {a.plan.replace(/^pro(\d+)$/,'Pro $1')||'套餐未知'} · {modelName(a.model)}</option>)}
        </select>
        {!initial && <button type="button" style={button} onClick={()=>{seq.current++; setData(null);setStatus('');}}>收起</button>}
      </div>
      <div style={{display:'flex',justifyContent:'space-between',flexWrap:'wrap',gap:4,margin:'8px 0 3px'}}>
        <b style={{color:C.accent}}>平均周额 {account.average==null?'待学习':amount(account.average)}</b>
        <span>乐观周额 {account.optimistic==null?'样本不足':amount(account.optimistic)}</span>
      </div>
      <div>{account.count} 个有效周期{account.volatile?' · 波动较大':''}{account.unknownSpeed?' · 部分速度未知，按 1× 暂估':''}</div>
      {trend && <AllowanceTrend key={keyFor(account)} account={account}/>}
      <div style={{fontSize:10,color:C.textDim,marginTop:3}}>
        {new Date(data.asOf).toLocaleTimeString('zh-CN',{hour12:false})} · {account.weeks.some(w=>w.skyShare!=null)?'按各期已记录的 Skydive 时长修正':'无可归属的 Skydive 时长，保留原估算'}
      </div>
      {account.plan==='pro100' && <label style={{display:'flex',alignItems:'center',gap:5,marginTop:6,flexWrap:'wrap'}}>
        均值对比
        <input aria-label="Pro 100 参考周额" type="number" min={1} step={100} style={{...button,width:78,color:C.text,cursor:'text'}}
          value={baseline} onChange={e=>setBaseline(e.target.value)}/> C
        {diff!=null && <b style={{color:C.accent}}>{diff>=0?'+':''}{diff.toFixed(1)}%</b>}
      </label>}
      {!!data.profiles?.length && !initial && <details style={{marginTop:6}}>
        <summary style={{cursor:'pointer',color:C.text}}>Skydive 账号归属 · {data.profiles.length} 个活动库</summary>
        {data.profiles.map(p=><div key={p.id} style={{padding:'6px 0',borderBottom:'1px solid '+C.border}}>
          <div>活动库 {p.id.slice(0,6).toUpperCase()} · 累计 {Math.floor(p.seconds/60)} 分 {Math.floor(p.seconds%60)} 秒</div>
          <div style={{display:'flex',justifyContent:'space-between',alignItems:'center',gap:4}}>
            <span>{p.owner?(p.inferred?'推定归属 ':'已绑定 ')+p.owner:'未绑定'}{p.last?' · 最近 '+date(p.last):''}</span>
            {p.owner && <button type="button" style={button} disabled={loading} onClick={()=>bind(p.id,null)}>取消绑定</button>}
            {(!p.owner || p.inferred && p.owner===data.currentLabel) && data.currentLabel &&
              <button type="button" style={button} disabled={loading} onClick={()=>bind(p.id,data.currentLabel!)}>{p.inferred?'确认归属':'绑定当前账号 '+data.currentLabel}</button>}
          </div>
        </div>)}
        <div>绑定会影响该库全部已记录时长。单账号、单库时推定归属，其余活动库需手动绑定。切换账号不会自动转移已绑定时长。</div>
      </details>}
      <details open={initial?true:undefined} style={{marginTop:5}}>
        <summary style={{cursor:'pointer',color:C.accent}}>查看样本与算法</summary>
        <div style={{display:'grid',gridTemplateColumns:'1fr 1fr 1.3fr 1.2fr',textAlign:'right',gap:4,margin:'6px 0'}}>
          <span>起始日</span><span>净已用</span><span>推算周额</span><span>状态</span>
          {account.weeks.map(w=><React.Fragment key={w.end}>
            <span>{date(w.start)}</span><span>{Number(w.netPct.toFixed(2))}%</span>
            <span>{amount(w.estimate)}</span><span>{w.reason||'计入'}</span>
          </React.Fragment>)}
        </div>
        <div>按日志创建账号分组，{data.unknown} 份无账号标识的会话未归属。跨账号续用同一会话可能产生偏差。</div>
        <div>按账号、套餐和主模型分开学习。主模型需占当期 C 点至少 90%，混合模型不计入。周额为本机 Codex 消耗除以扣除 Skydive 后的净已用比例。未记录的周期按原比例估算。</div>
        <div>近 90 天内取最近 6 个有效结束周期，已用至少 30%，归属、记录和费率完整。满 2 期显示平均值，满 3 期显示第 75 百分位的乐观值。中位数 {amount(account.median)}。</div>
        <div>额度指数 = 当期推算周额 ÷ 此前均值 × 100。100 表示与自身历史持平，进行中的周期不参与学习。</div>
        <div>参考值由你设定。估值未扣除其他设备和 ChatGPT 的共享消耗，不能据此判断账号信用。</div>
      </details>
    </div>}
  </section>;
}
