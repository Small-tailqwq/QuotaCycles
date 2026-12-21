// Copy a closed index or a SQLite backup to a private temporary directory.
// Never run repairs on the supplied database or publish source paths.
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const assert = require('node:assert/strict');
const { DatabaseSync, backup } = require('node:sqlite');
const { SqliteUsageIndexStorage, DefaultUsageIndex } = require('../dist/main/usageIndex');
const { listAllCodexSources, buildCodexUsageIndexSource } = require('../dist/main/providers/codex/sources');
const { replayWeeks } = require('../dist/main/providers/codex/cycleHistory');

async function run() {
  const input = new DatabaseSync(process.argv[2], {readOnly:true});
  const dir = fs.mkdtempSync(path.join(os.tmpdir(),'qc-rehearsal-'));
  const file = path.join(dir,'trial.sqlite');
  console.log('Isolated copy',dir);
  await backup(input,file);
  input.close();
  console.time('upgrade');
  const storage = new SqliteUsageIndexStorage(file);
  console.timeEnd('upgrade');
  const index = new DefaultUsageIndex(storage);
  const db = new DatabaseSync(file,{readOnly:true});
  db.prepare('ATTACH DATABASE ? AS original').run(path.resolve(process.argv[2]));
  const one = sql=>Object.values(db.prepare(sql).get())[0];
  const verify = () => {
    assert.equal(one('PRAGMA integrity_check'),'ok');
    assert.equal(db.prepare('pragma foreign_key_check').all().length,0);
    const cols = db.prepare('PRAGMA original.table_info(usage_entry)').all().map(c=>c.name).filter(n=>n!=='speed');
    assert.ok(cols.every(n=>/^[a-z_]+$/.test(n)));
    const selection = cols.join(',');
    assert.equal(one('SELECT count(*) FROM (SELECT '+selection+' FROM original.usage_entry EXCEPT SELECT '+selection+' FROM main.usage_entry)'),0);
    assert.equal(one('SELECT count(*) FROM original.usage_entry o JOIN main.usage_entry e USING(source_id,request_id) WHERE o.speed IS NOT NULL AND e.speed IS NOT o.speed'),0);
    assert.equal(one('SELECT count(*) FROM (SELECT * FROM original.usage_identity EXCEPT SELECT * FROM main.usage_identity)'),0);
    assert.equal(one(`SELECT count(*) FROM original.usage_bucket a LEFT JOIN main.usage_bucket b
      USING(source_id,provider,model,bucket_kind,bucket_start_ms)
      WHERE b.request_count IS NULL OR b.request_count<a.request_count OR b.total_tokens<a.total_tokens`),0);
  };
  verify();
  const snapshot = () => db.prepare(`SELECT count(*) AS rows,sum(input_tokens) AS input,sum(output_tokens) AS output,
    sum(cache_read_tokens) AS cached,sum(cost_usd) AS cost, (SELECT count(*) FROM usage_identity) AS identities,
    (SELECT count(*) FROM codex_history_day) AS days FROM usage_entry WHERE provider='codex'`).get();
  const sources = listAllCodexSources().sources.map(s=>buildCodexUsageIndexSource({},s));
  console.log('Before',snapshot(),sources.length);
  let previous;
  for(let pass=1;pass<=2;pass++) {
    let changed=0, n=0;
    console.time('pass'+pass);
    for(const {descriptor,scanner} of sources) {
      const result=await index.refreshSource(descriptor,scanner);
      if(result.status!=='unchanged')changed++;
      if(++n%100===0)console.log('Scanned',pass,n,changed);
    }
    console.timeEnd('pass'+pass);
    const current=snapshot();
    console.log('After',pass,current);
    verify();
    if(previous) { assert.equal(changed,0);assert.deepEqual(current,previous); }
    previous=current;
  }
  const histories=(await index.readSessionProjections(sources.map(s=>s.descriptor.sourceId))).map(p=>p.payload.codexHistory).filter(Boolean);
  const historyTotals = histories.flatMap(h=>Object.values(h.usage)).reduce((m,v)=>{
    m.tokens+=v.tokens;
    m.cost+=v.cost;
    return m;
  },{tokens:0,cost:0});
  const monthly = db.prepare("SELECT sum(total_tokens) AS tokens,sum(cost_usd) AS cost FROM usage_bucket WHERE provider='codex' AND bucket_kind='month'").get();
  console.log('Replay totals vs monthly',historyTotals,monthly);
  assert.equal(historyTotals.tokens,monthly.tokens);
  assert.ok(Math.abs(historyTotals.cost-monthly.cost)<0.00001);
  const weeks=replayWeeks([],histories,()=>false,Date.now());
  console.log('Replayed weeks',weeks.length,'incomplete',weeks.filter(w=>w.partial).length);
  console.log('Active MiB',(one('PRAGMA page_count')-one('PRAGMA freelist_count'))*one('PRAGMA page_size')/1048576);
  db.close();
  await index.close();
  console.log('Verified');
  if(!process.argv.includes('--keep')) fs.rmSync(dir,{recursive:true,force:true});
}
run().catch(e=>{console.error(e.message);process.exitCode=1;});
