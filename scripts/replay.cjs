const fs=require('fs'),path=require('path'),os=require('os');
const {addCodexCounts}=require('../dist/shared/codexCredits');
const {sampleCodex}=require('../dist/main/cycles');
const {newCodexAccountingState,codexUsageDecision}=require('../dist/main/providers/codex/accounting');
const {extractCodexUsageLine}=require('../dist/main/jsonlUsageExtractor');
const {createZstdDecompress}=require('node:zlib');
const {turnSpeeds,codexSpeed}=require('../dist/main/providers/codex/speed');
async function replay(){
let events=[],seen=new Map();
const sources=new Map();
for(const dir of ['sessions','archived_sessions']){
 const root=path.join(process.env.CODEX_HOME||path.join(os.homedir(),'.codex'),dir);
 if(!fs.existsSync(root))continue;
 for(const file of fs.readdirSync(root,{recursive:true}).filter(n=>/\.jsonl(\.zst)?$/i.test(n))){
  const id=path.basename(file).replace(/\.jsonl(\.zst)?$/i,'').slice(-36);
  if(!sources.has(id)||sources.get(id).endsWith('.zst')&&!file.endsWith('.zst'))sources.set(id,path.join(root,file));
 }
}
for(const [file,source] of sources){
 let model='',state=newCodexAccountingState(),i=0,tiers;

 if(fs.statSync(source).mtimeMs < Number(process.env.REPLAY_FROM_MS||0))continue;
 const raw=fs.createReadStream(source,{highWaterMark:262144});
 const input=source.endsWith('.zst')?raw.pipe(createZstdDecompress({chunkSize:262144})):raw;
 if(input!==raw)raw.on('error',e=>input.destroy(e));
 const lines=require('node:readline').createInterface({input,crlfDelay:Infinity});
 for await(const line of lines){
 let obj;try{obj=JSON.parse(line)}catch{continue}
 const p=obj.payload||{},t=Date.parse(obj.timestamp);
 if(obj.type==='turn_context')model=p.model||model;
 const d=codexUsageDecision(state,obj,file,file+ ++i,k=>seen.get(k));
 let cost=0,entry;
 if(d?.kind==='usage'&&!seen.has(d.identityKey)){
 seen.set(d.identityKey,file);
 entry=extractCodexUsageLine(file+i,line,t,model,d.usage)?.entry;
 if(entry){
  tiers??=turnSpeeds(state.sessionId,path.join(process.env.CODEX_HOME||path.join(os.homedir(),'.codex'),'logs_2.sqlite'));
  entry.speed=codexSpeed(p.service_tier)??tiers.get(p.turn_id??state.turnId);
 }
 cost=entry?.costUSD||0;
 }
 const q=p.rate_limits;
 if(Number.isFinite(t)&&(entry||q))events.push({t,cost,q,entry});
 }
}
events.sort((a,b)=>a.t-b.t);
let book={},total=0;
for(const [i,{t,cost,q}] of events.entries()){
 total+=cost;events[i].sum=total;
 if(!q||q.limit_id && q.limit_id!=='codex')continue;
 for(const w of [q.primary,q.secondary]){
 if(!w?.resets_at||w.resets_at*1000<=t)continue;
 const r=w.resets_at*1000,k=q.plan_type+' '+w.window_minutes;
 const from=r-w.window_minutes*60000;
 let lo=0,hi=i+1;
 while(lo<hi){const mid=(lo+hi)>>>1;if(events[mid].t<from)lo=mid+1;else hi=mid;}
 const c=total-(lo?events[lo-1].sum:0);
 sampleCodex(book[k]??=[],{t,r,c,p:w.used_percent},w.window_minutes*60000);
 }
}
const report=[];
for(const [key,rows] of Object.entries(book)){
 const minutes=Number(key.split(' ').at(-1));
 if(![300,10080].includes(minutes))continue;
 for(const [i,a] of rows.entries()){
  const end=Math.min(a.last.r,rows[i-1]?.start??Infinity);
  const data=new Map();
  for(const {t,entry:v} of events){
   if(!v||t<a.start||t>=end)continue;
   const model=v.model||'Unknown';
   const group=JSON.stringify([model,v.speed]);
   const m=data.get(group)||{model,speed:v.speed,tokens:0,cost:0};
   m.tokens+=v.inputTokens+v.outputTokens+v.cacheCreationTokens+v.cacheReadTokens;
   addCodexCounts(m,v);
   m.cost+=v.costUSD;
   data.set(group,m);
  }
  const models=[...data.values()];
  if(!models.length)continue;
  const cost=models.reduce((sum,m)=>sum+m.cost,0);
  const pct=a.last.p;
  const partial=a.first.p>=5 || events[0].t>a.start+300000;
  report.push({key:'codex.account.'+(minutes===300?'5h':'7d'),label:'Codex',plan:key.split(' ')[0],start:a.start,reset:a.last.r,end,pct,models,asOf:a.last.t,source:'replay',partial,full:!partial&&pct>=5&&cost>0?cost*100/pct:null});
 }
}
if(process.argv[2])fs.writeFileSync(process.argv[2],JSON.stringify(report));
for(const [k,rows] of Object.entries(book))for(const a of rows.slice(0,10))console.log(k,a.kind,new Date(a.start).toLocaleString(),new Date(Math.min(a.last.r,rows[rows.indexOf(a)-1]?.start??Infinity)).toLocaleString(),a.first.p,a.last.p,a.last.c.toFixed(2),a.full?.toFixed(2));

}
replay().catch(e=>{console.error(e);process.exitCode=1});
