import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { CODEX_SESSIONS_DIR } from './paths';
import { codexSpeed } from './speed';
import type { UsageEntry } from '../../usageIndex/types';
import { commitDays } from '../../usageIndex/historyDays';
import { newHistory } from './cycleHistory';

export const speedSchema = `
  CREATE TABLE IF NOT EXISTS codex_speed(
    thread TEXT, turn TEXT, speed TEXT, seen INTEGER NOT NULL,
    PRIMARY KEY(thread,turn)
  ) WITHOUT ROWID, STRICT;
  CREATE TABLE IF NOT EXISTS codex_pending(
    source_id TEXT, request_id TEXT, turn TEXT NOT NULL,
    PRIMARY KEY(source_id,request_id),
    FOREIGN KEY(source_id,request_id) REFERENCES usage_entry ON DELETE CASCADE
  ) WITHOUT ROWID, STRICT;
`;

// Only retain thread/turn IDs and requested tiers. A short lookback on restart
// intentionally replays tags, even if the external log database was replaced.
export class SpeedJournal {
  private cursor = 0;
  private lastTag = '';
  poll(db: DatabaseSync, file = join(CODEX_SESSIONS_DIR,'..','logs_2.sqlite')): number {
    const logs = new DatabaseSync(file,{readOnly:true});
    const tags: Array<[string,string,string|null,number]> = [];
    let end = 0, marker = '';
    try {
      logs.exec('BEGIN');
      const row = logs.prepare('SELECT id,ts,ts_nanos FROM logs ORDER BY id DESC LIMIT 1').get();
      if (!row) { this.cursor = 0; this.lastTag = ''; return 0; }
      end = Number(row.id);
      marker = row.ts + '-' + row.ts_nanos;
      const prior = this.cursor && logs.prepare('SELECT ts,ts_nanos FROM logs WHERE id=?').get(this.cursor);
      const from = prior && prior.ts + '-' + prior.ts_nanos === this.lastTag ? this.cursor : 0;
      if (from === end) return 0;
      const rows = logs.prepare(`SELECT thread_id,ts,substr(feedback_log_body,1,1024) AS prefix,
        substr(feedback_log_body,instr(feedback_log_body,'"service_tier"'),80) AS tier
        FROM logs WHERE id>=? AND target='feedback_tags' AND instr(feedback_log_body,' tags_json=')>0
        AND instr(feedback_log_body,'"service_tier"')>0`);
      for (const r of rows.iterate(from)) {
        const turn = /\bturn\.id="?([\w-]+)/.exec(String(r.prefix))?.[1];
        if (!turn || typeof r.thread_id !== 'string') continue;
        const speed = codexSpeed(/"service_tier"\s*:\s*"([^"]+)"/.exec(String(r.tier))?.[1]);
        tags.push([r.thread_id,turn,speed ?? null,Number(r.ts)]);
      }
    } finally { logs.close(); }

    let changed = 0;
    if (tags.length) {
      db.exec('BEGIN IMMEDIATE');
      try {
        const put = db.prepare(`INSERT INTO codex_speed VALUES(?,?,?,?)
          ON CONFLICT(thread,turn) DO UPDATE SET seen=max(seen,excluded.seen),
          speed=CASE WHEN speed=excluded.speed THEN speed END`);
        for (const tag of tags) put.run(...tag);
        const pending = db.prepare(`SELECT e.source_id,e.request_id,e.timestamp_ms AS timestampMs,e.model,
          e.input_tokens AS inputTokens,e.cache_read_tokens AS cacheReadTokens,e.output_tokens AS outputTokens,
          e.cost_usd AS costUSD,s.speed FROM codex_pending p JOIN usage_entry e USING(source_id,request_id)
          JOIN codex_speed s ON p.source_id='codex:'||s.thread AND p.turn=s.turn
          WHERE e.speed IS NULL AND s.speed IS NOT NULL`).all();
        const write = db.prepare('UPDATE usage_entry SET speed=? WHERE source_id=? AND request_id=? AND speed IS NULL');
        const clear = db.prepare('DELETE FROM codex_pending WHERE source_id=? AND request_id=?');
        const groups = new Map<string,UsageEntry[]>();
        for (const r of pending) {
          if (!write.run(r.speed,r.source_id,r.request_id).changes) continue;
          clear.run(r.source_id,r.request_id);
          const id = String(r.source_id);
          const rows = groups.get(id) ?? [];
          rows.push(r as unknown as UsageEntry);
          groups.set(id,rows);
          changed++;
        }
        for (const [id,rows] of groups) commitDays(db,id,newHistory(),rows,rows.map(r=>({...r,speed:undefined})));
        db.exec('COMMIT');
      } catch (error) { db.exec('ROLLBACK'); throw error; }
    }
    this.cursor=end;
    this.lastTag=marker;
    return changed;
  }
}
