import {createHash} from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, relative } from 'node:path';
import type { Interval, SkyUsage } from '../shared/skydive';

// Local history can expire. Retain just the observed time ranges, never task contents.
export function mergeActivity(previous:Interval[], points:number[]):Interval[] {
  const spans:Interval[]=[];
  for (const [a,b] of [...previous,...points.map((n):Interval=>[n,n])].sort((x,y)=>x[0]-y[0])){
    const last=spans[spans.length-1];
    if(last && a-last[1]<=60000)last[1]=Math.max(last[1],b);
    else spans.push([a,b]);
  }
  return spans;
}
function folders(dir:string){
  return readdirSync(dir,{withFileTypes:true}).filter(d=>d.isDirectory()&&!d.isSymbolicLink()).map(d=>join(dir,d.name));
}
export type SkyProfiles = Record<string,{intervals:Interval[]; owner?:string|null; inferred?:boolean}>;

function soleAccount(root:string,active:string) {
  try {
    const db=new DatabaseSync(join(root,'..','..','state_5.sqlite'),{readOnly:true});
    try {
      const ids=db.prepare('SELECT DISTINCT creator_account_id AS id FROM threads WHERE creator_account_id IS NOT NULL LIMIT 2').all();
      return ids.length===1 && createHash('sha256').update('account:'+ids[0].id).digest('hex').slice(0,32)===active;
    } finally {db.close();}
  } catch {return false;}
}

export class SkyReader {
  state:SkyUsage['state']='unavailable';
  private checked=0;
  private lastAccount?: string|null;
  private available=new Set<string>();
  constructor(public intervals:Interval[]=[],private root=join(process.env.CODEX_HOME||join(homedir(),'.codex'),'skydive','tasks'),
    public profiles:SkyProfiles={}){}

  byAccount() {
    const intervals:Record<string,Interval[]>={};
    for (const profile of Object.values(this.profiles)) {
      if (!profile.owner) continue;
      const merged=[...(intervals[profile.owner]??[]),...profile.intervals].sort((a,b)=>a[0]-b[0]);
      // Merge overlaps, but never fill a gap between separate profiles.
      const result:Interval[]=[];
      for(const [a,b] of merged){
        const prev=result[result.length-1];
        if(prev && prev[1]>=a)prev[1]=Math.max(b,prev[1]);
        else result.push([a,b]);
      }
      intervals[profile.owner]=result;
    }
    return intervals;
  }

  bind(id:string, owner:string|null) {
    if(!Object.prototype.hasOwnProperty.call(this.profiles,id)) throw new Error('Unknown activity profile');
    this.profiles[id].owner=owner;
    this.profiles[id].inferred=false;
    this.select(this.lastAccount);
  }

  private select(active?:string|null) {
    const keys=Object.keys(this.profiles);
    if(active===undefined && keys.length===1){
      this.intervals=this.profiles[keys[0]].intervals;
      this.state=this.available.size?'ok':'unavailable';
      return;
    }
    this.intervals=active ? this.byAccount()[active]??[] : [];
    const bound=keys.filter(k=>active && this.profiles[k].owner===active);
    this.state=bound.some(k=>this.available.has(k))?'ok':bound.length||!keys.length?'unavailable':'ambiguous';
  }

  refresh(now:number, active?:string|null) {
    if(this.checked && now-this.checked<15000 && active===this.lastAccount)return;
    this.checked=now;
    this.lastAccount=active;
    this.available.clear();
    let files:string[]=[];
    try {
      files=folders(this.root).flatMap(folders).filter(d=>readdirSync(d,{withFileTypes:true}).some(f=>f.isFile()&&f.name==='primary.sqlite3'));
    } catch {this.select(active);return;}
    const old=Object.keys(this.profiles).length===0 && files.length===1 ? this.intervals : [];
    const canInfer=active && files.length===1 && soleAccount(this.root,active);
    for(const folder of files){
      const key=createHash('sha256').update(relative(this.root,folder)).digest('hex').slice(0,16);
      try {
        const db=new DatabaseSync(join(folder,'primary.sqlite3'),{readOnly:true});
        try {
          const times=db.prepare('SELECT DISTINCT created FROM history_items WHERE created>0 AND created<=? ORDER BY created').all(now/1000)
            .map(row=>Math.round(Number(row.created)*1000)).filter(Number.isFinite);
          const profile=this.profiles[key]??={intervals:old};
          profile.intervals=mergeActivity(profile.intervals,times).filter(([,b])=>b>=now-370*86400000);
          if(profile.owner===undefined && canInfer && Object.keys(this.profiles).length===1){
            profile.owner=active;
            profile.inferred=true;
          }
          this.available.add(key);
        } finally {db.close();}
      } catch { /* One locked store must not hide the others. */ }
    }
    this.select(active);
  }
}
