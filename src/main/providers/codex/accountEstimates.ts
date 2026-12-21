import {measureSky,type Interval} from '../../../shared/skydive';
type Activity=Record<string,Interval[]>;
import {createHash} from 'node:crypto';
import {createReadStream} from 'node:fs';
import {DatabaseSync} from 'node:sqlite';
import {createZstdDecompress} from 'node:zlib';
import {Worker, isMainThread, workerData, parentPort} from 'node:worker_threads';
import {ASTRA,estimatePlan,modelMix,normalizePlan,type AccountEstimates} from '../../../shared/accountEstimate';
import {restoreDays} from '../../usageIndex/historyDays';
import {unpackState} from '../../usageIndex/storageMaintenance';
import {listAllCodexSources} from './sources';
import {isCodexArchive} from './archive';
import {replayWeeks,type CodexHistory} from './cycleHistory';

type Owner = {key:string; scoped:boolean};
type Source = {owner?:Owner; history:CodexHistory};
export function creator(payload: Record<string,unknown>): Owner | undefined {
  const account = payload.creator_account_id;
  if (typeof account!=='string' || !account.trim()) return;
  return {key:createHash('sha256').update('account:'+account.trim()).digest('hex').slice(0,32),
    scoped:payload.account_scoped===true};
}

// Read only the first JSONL record. Do not attach a missing creator to the
// logged-in user, and never transfer raw identifiers or prompts to the UI.
async function readCreator(file: string) {
  const raw = createReadStream(file,{highWaterMark:16384});
  const input = isCodexArchive(file) ? raw.pipe(createZstdDecompress()) : raw;
  if (input!==raw) raw.on('error',error=>input.destroy(error));
  try {
    let size=0;
    const parts:Buffer[]=[];
    for await (const chunk of input) {
      const data=Buffer.from(chunk);
      const newline=data.indexOf(10);
      const piece=newline<0 ? data : data.subarray(0,newline);
      size+=piece.length;
      if(size>2*1024*1024) return;
      parts.push(piece);
      if(newline>=0) break;
    }
    const meta=JSON.parse(Buffer.concat(parts).toString('utf8'));
    if(meta.type==='session_meta') return creator(meta.payload);
  } catch { return; }
  finally { input.destroy(); raw.destroy(); }
}

export function groupAccounts(sources: Source[], active: string|null, now:number, activeReset?:number, activity:Activity={}): AccountEstimates {
  const groups=new Map<string,CodexHistory[]>();
  const uncertainTimes:number[]=[];
  let unknown=0;
  for(const {owner,history} of sources) {
    if(!owner?.scoped) {
      for(const row of Object.values(history.usage)) uncertainTimes.push(row.timestampMs);
    }
    if(!owner) { unknown++; continue; }
    const items=groups.get(owner.key) ?? [];
    items.push(history);
    groups.set(owner.key,items);
  }
  const accounts:AccountEstimates['accounts']=[];
  for(const [key,histories] of groups) {
    const weeks=replayWeeks([],histories,()=>false,now,key===active ? activeReset : undefined,true);
    const uncertain=new Set<number>();
    const samples=histories.flatMap(h=>Object.values(h.limits));
    for(const week of weeks) {
      if (activity[key]) {
        week.sky=measureSky(activity[key],week.start,Math.min(week.asOf,week.end),week.plan??'');
      }
      const plans=new Set(samples.filter(s=>Math.abs(s.reset-week.reset)<=600000)
        .map(s=>normalizePlan(s.plan)).filter(Boolean));
      if(plans.size!==1 || uncertainTimes.some(t=>t>=week.start && t<week.end)) uncertain.add(week.reset);
    }
    for(const plan of new Set(weeks.map(r=>normalizePlan(r.plan)))) {
      const samePlan=weeks.filter(r=>normalizePlan(r.plan)===plan);
      for (const model of new Set(samePlan.map(r=>modelMix(r).model))) {
        const stats=estimatePlan(samePlan,now,uncertain,model);
        if (!stats.weeks.length) continue;
        accounts.push({...stats,plan,current:key===active,label:key.slice(0,6).toUpperCase()});
      }
    }
  }
  accounts.sort((a,b)=>Number(b.current)-Number(a.current) || Number(b.weeks[0].active)-Number(a.weeks[0].active)
    || Number(b.model===ASTRA)-Number(a.model===ASTRA) || b.weeks[0].start-a.weeks[0].start);
  return {accounts,unknown,sources:sources.length,asOf:now};
}

async function collect(file:string,active:string|null,excluded:string[],activeReset?:number,activity:Activity={}) {
  const ignore=new Set(excluded.map(s=>s.toLowerCase()));
  const owners=new Map<string,Owner>();
  const files=listAllCodexSources().sources;
  for(let i=0;i<files.length;i+=8) {
    await Promise.all(files.slice(i,i+8).map(async s=>{
      const owner=await readCreator(s.filePath);
      if(owner) owners.set(s.sourceId,owner);
    }));
  }
  const db=new DatabaseSync(file,{readOnly:true});
  const sources:Source[]=[];
  try {
    db.exec('BEGIN');
    const rows=db.prepare("SELECT source_id,payload_json FROM usage_session_hot WHERE provider='codex'");
    for(const row of rows.iterate()) {
      const payload=JSON.parse(unpackState(String(row.payload_json)));
      const history=payload.codexHistory as CodexHistory | undefined;
      if(!history || history.external || history.projects?.some(k=>ignore.has(k.toLowerCase()))) continue;
      const sourceId=String(row.source_id);
      restoreDays(db,[{sourceId,provider:'codex',updatedAt:0,byteSize:0,payload}]);
      sources.push({owner:owners.get(sourceId),history});
    }
  } finally { db.close(); }
  return groupAccounts(sources,active,Date.now(),activeReset,activity);
}

const inFlight = new Map<string,Promise<AccountEstimates>>();
export function readAccountEstimates(file:string,active:string|null,excluded:readonly string[],activeReset?:number,activity:Activity={}) {
  const key = JSON.stringify([file,active,excluded,activeReset,activity]);
  const existing = inFlight.get(key);
  if(existing) return existing;
  const request=new Promise<AccountEstimates>((resolve,reject)=>{
    const worker=new Worker(__filename,{workerData:{kind:'account-weeks',file,active,excluded,activeReset,activity}});
    worker.once('message',resolve);
    worker.once('error',reject);
    worker.once('exit',code=>reject(new Error('Account estimates stopped: '+code)));
  }).finally(()=>{ inFlight.delete(key); });
  inFlight.set(key,request);
  return request;
}
if(!isMainThread && workerData?.kind==='account-weeks') {
  void collect(workerData.file,workerData.active,workerData.excluded,workerData.activeReset,workerData.activity).then(result=>parentPort!.postMessage(result));
}
