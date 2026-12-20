import { DatabaseSync } from 'node:sqlite';
import { readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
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
export class SkyReader {
  state:SkyUsage['state']='unavailable';
  private checked=0;
  constructor(public intervals:Interval[]=[],private root=join(process.env.CODEX_HOME||join(homedir(),'.codex'),'skydive','tasks')){}
  refresh(now:number) {
    if(this.checked && now-this.checked<15000)return;
    this.checked=now;
    try {
      const files=folders(this.root).flatMap(folders).filter(d=>readdirSync(d,{withFileTypes:true}).some(f=>f.isFile()&&f.name==='primary.sqlite3'));
      if(files.length!==1){this.state=files.length?'ambiguous':'unavailable';return;}
      const db=new DatabaseSync(join(files[0],'primary.sqlite3'),{readOnly:true});
      try {
        const times=db.prepare('SELECT DISTINCT created FROM history_items WHERE created>0 AND created<=? ORDER BY created').all(now/1000)
          .map(row=>Math.round(Number(row.created)*1000)).filter(Number.isFinite);
        this.intervals=mergeActivity(this.intervals,times).filter(([,b])=>b>=now-370*86400000);
        this.state='ok';
      } finally {db.close();}
    }catch{this.state='unavailable';}
  }
}
