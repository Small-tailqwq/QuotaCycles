const {test}=require('node:test'),assert=require('node:assert/strict');
const {mergeActivity,SkyReader}=require('../dist/main/skydive');
const {measureSky,adjustedPct,skyDuration}=require('../dist/shared/skydive');
const {creditSummary}=require('../dist/shared/codexCredits');
test('merge repeated scans and clip sessions at an early reset',()=>{
 const s=mergeActivity([], [5000,65000,65000,126001,130001]);
 assert.deepEqual(mergeActivity(s,[5000,65000,130001]),s);
 assert.equal(measureSky(s,0,25000,'prolite','ok').seconds,20);
 assert.equal(measureSky(s,25000,140000,'prolite','ok').seconds,44);
 assert.equal(measureSky(s,0,140000,'plus','ok').share,null);
 assert.equal(measureSky([],0,140000,'prolite','ok').share,null);
 assert.equal(measureSky(s,0,140000,'prolite','ambiguous').share,null);
});
test('shared percentage is adjusted once, remaining uses shared consumption',()=>{
 const s=measureSky([[0,600000]],0,999999,'prolite','ok');
 assert.equal(skyDuration(s.seconds),'10 分 0 秒');
 const pct=adjustedPct(21,s);
 const m={model:'gpt-6.3-astra',input:1000000,cached:300000000,output:510000};
 const v=creditSummary([m],pct);
 assert.equal(Math.round(v.full),21000);
 assert.equal(Math.round(v.full*.79),16590);
 assert.equal(creditSummary([m],adjustedPct(3,s)).full,null);
});
test('read only timestamp column from local SQLite and preserve expired fragments',()=>{
 const fs=require('fs'),path=require('path'),{DatabaseSync}=require('node:sqlite');
 const dir=fs.mkdtempSync(path.join(require('os').tmpdir(),'sky-usage-'));
 const folder=path.join(dir,'app','profile');fs.mkdirSync(folder,{recursive:true});
 const db=new DatabaseSync(path.join(folder,'primary.sqlite3'));
 db.exec('CREATE TABLE history_items(created REAL); INSERT INTO history_items VALUES(20),(35),(36),(89999)');
 const reader=new SkyReader([],dir);reader.refresh(100000);
 assert.deepEqual(reader.intervals,[[20000,36000]]);
 db.exec('DELETE FROM history_items');db.close();reader.refresh(140000);
 assert.deepEqual(reader.intervals,[[20000,36000]]);
 fs.rmSync(dir,{recursive:true});
});

test('multiple activity stores stay separate after account switching, unbinding and restart',t=>{
 const fs=require('node:fs'),path=require('node:path'),{DatabaseSync}=require('node:sqlite');
 const dir=fs.mkdtempSync(path.join(require('node:os').tmpdir(),'qc-profiles-'));
 t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
 for (const [name,first,last] of [['one',10,40],['two',30,80]]) {
   const folder=path.join(dir,'app',name);
   fs.mkdirSync(folder,{recursive:true});
   const db=new DatabaseSync(path.join(folder,'primary.sqlite3'));
   db.exec('CREATE TABLE history_items(created REAL)');
   db.prepare('INSERT INTO history_items VALUES(?),(?)').run(first,last);
   db.close();
 }
 const s=new SkyReader([],dir);
 s.refresh(100000,'a');
 assert.equal(s.state,'ambiguous');
 const [one,two]=Object.keys(s.profiles).sort((a,b)=>s.profiles[a].intervals[0][0]-s.profiles[b].intervals[0][0]);
 s.bind(one,'a');s.bind(two,'b');
 assert.deepEqual(s.intervals,[[10000,40000]]);
 s.refresh(100001,'b');
 assert.deepEqual(s.intervals,[[30000,80000]]);
 const restored=new SkyReader([],dir,JSON.parse(JSON.stringify(s.profiles)));
 restored.refresh(100002,'a');
 assert.deepEqual(restored.intervals,[[10000,40000]]);
 restored.bind(two,'a');
 assert.deepEqual(restored.intervals,[[10000,80000]]);
 restored.bind(one,null);restored.bind(two,null);
 assert.deepEqual(restored.intervals,[]);
 assert.throws(()=>restored.bind('not-real','a'));
});
