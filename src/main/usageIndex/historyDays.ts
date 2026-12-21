import { isMainThread, parentPort, workerData } from 'node:worker_threads';
import { unpackState } from './storageMaintenance';
import { DatabaseSync } from 'node:sqlite';
import { deflateRawSync, inflateRawSync } from 'node:zlib';
import { replayWeeks, addHistoryUsage, newHistory, type CodexHistory } from '../providers/codex/cycleHistory';
import type { UsageEntry, UsageSessionProjection } from './types';

const dayOf = (ms: number) => Math.floor(ms / 86_400_000);
function decode(data: Uint8Array): CodexHistory['usage'] {
  return JSON.parse(inflateRawSync(data,{maxOutputLength:128*1024*1024}).toString());
}

// Retain second-level boundaries for early resets, outside the hot session JSON.
// Rewrite only affected UTC days within the same transaction as usage buckets.
export function commitDays(db: DatabaseSync, source: string, history: CodexHistory,
  added: Iterable<UsageEntry>, removed: Iterable<UsageEntry>, replace = false) {
  const days = new Map<number,CodexHistory>();
  if (replace) db.prepare('DELETE FROM codex_history_day WHERE source_id=?').run(source);
  const read = db.prepare('SELECT data FROM codex_history_day WHERE source_id=? AND day=?');
  const get = (ms: number) => {
    const key = dayOf(ms);
    let group = days.get(key);
    if (!group) {
      group = newHistory();
      const row = read.get(source,key);
      if (row) group.usage = decode(row.data as Uint8Array);
      days.set(key,group);
    }
    return group;
  };
  // A legacy checkpoint can supply already-owned contributions on first upgrade.
  for (const [key,row] of Object.entries(history.usage)) get(row.timestampMs).usage[key] = row;
  history.usage = {};
  for (const e of removed) addHistoryUsage(get(e.timestampMs),e,-1);
  for (const e of added) addHistoryUsage(get(e.timestampMs),e);
  const write = db.prepare('INSERT OR REPLACE INTO codex_history_day VALUES(?,?,?)');
  for (const [day, group] of days) {
    write.run(source,day,deflateRawSync(JSON.stringify(group.usage),{level:1}));
  }
}

export function restoreDays(db: DatabaseSync, projections: UsageSessionProjection[]) {
  const read = db.prepare('SELECT data FROM codex_history_day WHERE source_id=?');
  for (const p of projections) {
    const history = p.payload.codexHistory as CodexHistory | undefined;
    if (!history) continue;
    for (const row of read.iterate(p.sourceId)) Object.assign(history.usage,decode(row.data as Uint8Array));
  }
}

// Read all retained sources, including local logs subsequently removed or archived.
// Send only the compact reports to Electron, never the full per-second history.
if (!isMainThread && workerData?.kind === 'replay-weeks') {
  const db = new DatabaseSync(workerData.file,{readOnly:true});
  try {
    db.exec('BEGIN');
    const histories: CodexHistory[] = [];
    const read = db.prepare('SELECT data FROM codex_history_day WHERE source_id=?');
    const rows = db.prepare("SELECT source_id,payload_json FROM usage_session_hot WHERE provider='codex'");
    for (const row of rows.iterate()) {
      const history = JSON.parse(unpackState(String(row.payload_json))).codexHistory as CodexHistory | undefined;
      if (!history || history.external) continue;
      for (const part of read.iterate(row.source_id)) Object.assign(history.usage,decode(part.data as Uint8Array));
      histories.push(history);
    }
    const ignore = new Set(workerData.excluded.map((name:string)=>name.toLowerCase()));
    const result = replayWeeks(workerData.previous,histories,keys=>keys.some(k=>ignore.has(k.toLowerCase())),
      workerData.now,workerData.active);
    parentPort!.postMessage(result);
  } finally { db.close(); }
}
