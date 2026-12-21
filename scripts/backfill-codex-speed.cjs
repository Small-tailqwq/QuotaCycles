// Run after build:main. Dry run unless --apply is supplied. Close the app before applying.
const { DatabaseSync, backup } = require('node:sqlite');
const { resolve, dirname, join } = require('node:path');
const { mkdirSync } = require('node:fs');
const { SqliteUsageIndexStorage } = require('../dist/main/usageIndex');
const { listAllCodexSources, buildCodexUsageIndexSource } = require('../dist/main/providers/codex/sources');

async function main() {
  if (!process.argv[2]) throw Error('Expected usage-index.sqlite path');
  const file = resolve(process.argv[2]);
  const apply = process.argv[3] === '--apply';
  const input = new DatabaseSync(file, { readOnly: true });
  const version = input.prepare('PRAGMA user_version').get().user_version;
  if (![6,7,8].includes(version)) throw Error('Unsupported schema');
  const pending = input.prepare("SELECT DISTINCT source_id FROM usage_entry WHERE provider='codex'" +
    (version >= 7 ? ' AND speed IS NULL' : '')).all();
  const wanted = new Set(pending.map(r => r.source_id));
  const matches = new Map();
  const lookup = input.prepare(`SELECT e.request_id FROM usage_entry e
    WHERE e.provider='codex' AND e.source_id=? AND e.timestamp_ms=? AND e.model=?
      AND e.input_tokens=? AND e.cache_read_tokens=? AND e.output_tokens=?
      AND (e.request_id=? OR e.request_id IN (SELECT request_id FROM usage_identity
        WHERE provider='codex' AND source_id=e.source_id AND identity_key=?))
      ${version >= 7 ? 'AND e.speed IS NULL' : ''}`);
  for (const source of listAllCodexSources().sources) {
    if (!wanted.has(source.sourceId)) continue;
    const { descriptor, scanner } = buildCodexUsageIndexSource({},source);
    const batch = await scanner.scan({ source: descriptor, mode: 'rebuild', checkpoint: null, previousSessionProjection: null });
    for (const e of batch.entries) {
      if (!e.speed) continue;
      const response = e.identityAliases?.find(id => id.startsWith('codex:response:'));
      const rows = lookup.all(source.sourceId,e.timestampMs,e.model,e.inputTokens,e.cacheReadTokens,e.outputTokens,e.requestId,response ?? null);
      if (rows.length !== 1) continue;
      const args = [e.speed,source.sourceId,rows[0].request_id,e.timestampMs,e.model,e.inputTokens,e.cacheReadTokens,e.outputTokens];
      const key = JSON.stringify(args.slice(1,3));
      matches.set(key, matches.has(key) && matches.get(key)?.[0] !== e.speed ? null : args);
    }
  }
  const updates = [...matches.values()].filter(Boolean);
  console.log('Matched', updates.length, 'Fast',updates.filter(a=>a[0]==='Fast').length,'Ultrafast',updates.filter(a=>a[0]==='Ultrafast').length);
  if (!apply || !updates.length) { input.close(); return; }
  const dir = join(dirname(file),'usage-speed-backups');
  mkdirSync(dir,{recursive:true});
  const copy = join(dir,Date.now()+'.sqlite');
  await backup(input,copy);
  input.close();
  console.log('Backup',copy);
  const storage = new SqliteUsageIndexStorage(file);
  await storage.close();
  const db = new DatabaseSync(file);
  try {
    db.exec('BEGIN IMMEDIATE');
    const write = db.prepare(`UPDATE usage_entry SET speed=? WHERE provider='codex' AND speed IS NULL
      AND source_id=? AND request_id=? AND timestamp_ms=? AND model=? AND input_tokens=? AND cache_read_tokens=? AND output_tokens=?`);
    const {commitDays}=require('../dist/main/usageIndex/historyDays');
    const {newHistory}=require('../dist/main/providers/codex/cycleHistory');
    const days=db.prepare('SELECT 1 FROM codex_history_day WHERE source_id=? AND day=?');
    const cost=db.prepare('SELECT cost_usd FROM usage_entry WHERE source_id=? AND request_id=?');
    const groups=new Map();
    for (const args of updates) {
      if (write.run(...args).changes !== 1) throw Error('Usage changed, retry');
      const [speed,id,request,timestampMs,model,inputTokens,cacheReadTokens,outputTokens]=args;
      if (!days.get(id,Math.floor(timestampMs/86400000))) continue;
      const entries=groups.get(id) ?? [];
      entries.push({speed,timestampMs,model,inputTokens,cacheReadTokens,outputTokens,costUSD:cost.get(id,request).cost_usd});
      groups.set(id,entries);
    }
    for (const [id,entries] of groups) commitDays(db,id,newHistory(),entries,entries.map(e=>({...e,speed:undefined})));
    db.exec('COMMIT');
    console.log('Updated',updates.length);
  } finally { db.close(); }
}
main().catch(err=>{console.error(err);process.exitCode=1;});
