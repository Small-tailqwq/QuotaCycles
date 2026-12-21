const test = require('node:test');
const assert = require('node:assert/strict');
const {DatabaseSync} = require('node:sqlite');
const fs = require('node:fs'), path = require('node:path'), os = require('node:os');
const {SqliteUsageIndexStorage} = require('../dist/main/usageIndex');
const {SpeedJournal} = require('../dist/main/providers/codex/speedJournal');
const {newHistory, addHistoryUsage, replayWeeks, observeWeek} = require('../dist/main/providers/codex/cycleHistory');
const {packState, unpackState} = require('../dist/main/usageIndex/storageMaintenance');
const {creditSummary} = require('../dist/shared/codexCredits');

const now=Date.now();
const usage = (id,speed) => ({provider:'codex',requestId:id,identityKey:id,identityAliases:['alias:'+id],
  timestampMs:now,model:'gpt-6.2-sol',inputTokens:1000000,outputTokens:0,cacheCreationTokens:0,cacheReadTokens:0,
  costUSD:1,cacheSavingsUSD:0,...(speed?{speed}:{speedTurn:id})});
const commit = (entries) => ({mode:'rebuild',source:{provider:'codex',kind:'file',parserVersion:7,
  sourceId:'codex:thread',version:{token:'one',size:1}},batch:{entries,checkpoint:{byteOffset:1},
  rebuildCoverage:{kind:'full'}, sessionProjection:{sourceId:'codex:thread',provider:'codex',updatedAt:now,byteSize:1,
    payload:{codexHistory:newHistory()}}}});

test('late tags survive log rotation and update only unknown request and daily history',async t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'qc-journal-'));
  const file=path.join(dir,'logs.sqlite');
  const logs=new DatabaseSync(file);
  const storage=new SqliteUsageIndexStorage(':memory:');
  t.after(async()=>{logs.close();await storage.close();fs.rmSync(dir,{recursive:true,force:true});});
  logs.exec('CREATE TABLE logs(id INTEGER PRIMARY KEY,thread_id TEXT,ts INTEGER,ts_nanos INTEGER,target TEXT,feedback_log_body TEXT)');
  const tag=(id,speed)=>logs.prepare("INSERT INTO logs VALUES(NULL,'thread',?,0,'feedback_tags',?)").run(
    Math.floor(now/1000),'turn{turn.id='+id+'} tags_json='+JSON.stringify({service_tier:speed}));
  const journal=new SpeedJournal();
  tag('a','priority');
  journal.poll(storage.database,file);
  logs.exec('DELETE FROM logs');
  await storage.commitSource(commit([usage('a'),usage('b'),usage('c','Standard'),usage('d')]));
  tag('b','ultrafast');tag('c','priority');tag('d','priority');tag('d','default');
  assert.equal(journal.poll(storage.database,file),1);
  assert.equal(journal.poll(storage.database,file),0);
  const rows=await storage.queryEntries({});
  assert.deepEqual(rows.sort((a,b)=>a.requestId.localeCompare(b.requestId)).map(r=>r.speed),['Fast','Ultrafast','Standard',undefined]);
  assert.equal(storage.database.prepare('SELECT count(*) n FROM usage_execution').get().n,4);
  assert.equal(storage.database.prepare('SELECT count(*) n FROM usage_identity').get().n,8);
  const read=async()=>Object.values((await storage.readSessionProjections())[0].payload.codexHistory.usage);
  const history=await read();
  assert.equal(history.length,4);
  assert.equal(creditSummary(history,20).used,500);
  await storage.compact(now+9*86400000);
  assert.equal((await storage.queryEntries({})).length,0);
  assert.deepEqual(await read(),history);
  assert.equal(storage.identitySource('codex','alias:a'),'codex:thread');
  await storage.reset();
  assert.equal(storage.identitySource('codex','alias:a'),undefined);
  assert.equal(storage.database.prepare('SELECT count(*) n FROM codex_history_day').get().n,0);
});

test('same-second speeds stay distinct through replay and live reports win',()=>{
  const h=newHistory();
  const end=Math.floor(now/1000)*1000+60000;
  observeWeek(h,{rate_limits:{primary:{window_minutes:10080,used_percent:50,resets_at:end/1000}}},now);
  for(const speed of ['Standard','Fast','Ultrafast'])addHistoryUsage(h,usage(speed,speed));
  const [week]=replayWeeks([],[h],()=>false,end+1);
  assert.equal(week.models.length,3);
  assert.equal(creditSummary(week.models,50).used,450);
  const live={...week,source:'live',pct:75};
  assert.deepEqual(replayWeeks([live],[h],()=>false,end+1),[live]);
});

test('checkpoint compression is lossless and refuses damaged data',()=>{
  const raw=JSON.stringify({resumeState:'测试😸'.repeat(20000)});
  const packed=packState(raw);
  assert.ok(packed.length<raw.length/5);
  assert.equal(unpackState(packed),raw);
  assert.throws(()=>unpackState(packed.slice(0,-10)));
  assert.equal(unpackState('{}'),'{}');
});

test('background replay recovers compressed days after detail expiry without reading the original log',async t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'qc-retained-'));
  const file=path.join(dir,'index.sqlite');
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const storage=new SqliteUsageIndexStorage(file);
  const rows=commit([usage('fast','Fast'),usage('std','Standard')]);
  const reset=Math.floor(now/1000)+60;
  observeWeek(rows.batch.sessionProjection.payload.codexHistory,
    {rate_limits:{primary:{window_minutes:10080,used_percent:25,resets_at:reset}}},now);
  rows.source.projectKeys=['hidden'];
  await storage.commitSource(rows);
  await storage.compact(now+10*86400000);
  await storage.close();
  const index=await require('../dist/main/usageIndex').openUsageIndex(file);
  try {
    const results=await index.replayCodexWeeks([],[],now+10*86400000);
    assert.equal(results.length,1);
    assert.equal(creditSummary(results[0].models,25).used,150);
    assert.deepEqual(await index.replayCodexWeeks([],['HIDDEN'],now+10*86400000),[]);
    assert.deepEqual(await index.replayCodexWeeks(results,[],now+10*86400000),results);
  } finally {await index.close();}
});
