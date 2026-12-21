import { DatabaseSync } from 'node:sqlite';
import { deflateRawSync, inflateRawSync } from 'node:zlib';
import * as path from 'node:path';
import * as fs from 'node:fs';

// Keep the alias API used by accounting and pricing revisions. Multiple aliases
// share a subject only when all fields agree, including protected replay seeds.
const match = `provider=NEW.provider AND source_id=NEW.source_id AND request_id=NEW.request_id
  AND timestamp_ms=NEW.timestamp_ms AND origin_id=NEW.origin_id AND fingerprint=NEW.fingerprint`;
const ensure = `INSERT INTO usage_execution(provider,source_id,request_id,timestamp_ms,origin_id,fingerprint)
  SELECT NEW.provider,NEW.source_id,NEW.request_id,NEW.timestamp_ms,NEW.origin_id,NEW.fingerprint
  WHERE NOT EXISTS(SELECT 1 FROM usage_execution WHERE ${match});`;

export const storageSchema = `
CREATE TABLE usage_execution(
  id INTEGER PRIMARY KEY, provider TEXT NOT NULL, source_id TEXT NOT NULL, request_id TEXT NOT NULL,
  timestamp_ms INTEGER NOT NULL, origin_id TEXT NOT NULL, fingerprint TEXT NOT NULL
) STRICT;
CREATE INDEX execution_owner ON usage_execution(provider,source_id,request_id);
CREATE TABLE usage_alias(
  provider TEXT NOT NULL, identity_key TEXT NOT NULL, execution INTEGER NOT NULL REFERENCES usage_execution(id),
  PRIMARY KEY(provider,identity_key)
) WITHOUT ROWID, STRICT;
CREATE INDEX alias_execution ON usage_alias(execution);
CREATE VIEW usage_identity AS SELECT a.provider,a.identity_key,e.source_id,e.request_id,
  e.timestamp_ms,e.origin_id,e.fingerprint FROM usage_alias a JOIN usage_execution e ON a.execution=e.id AND e.provider=a.provider;
CREATE TRIGGER identity_insert INSTEAD OF INSERT ON usage_identity BEGIN
  ${ensure}
  INSERT INTO usage_alias VALUES(NEW.provider,NEW.identity_key,(SELECT id FROM usage_execution WHERE ${match}));
END;
CREATE TRIGGER identity_update INSTEAD OF UPDATE ON usage_identity BEGIN
  ${ensure}
  UPDATE usage_alias SET execution=(SELECT id FROM usage_execution WHERE ${match})
    WHERE provider=OLD.provider AND identity_key=OLD.identity_key;
END;
CREATE TRIGGER alias_release AFTER UPDATE OF execution ON usage_alias WHEN OLD.execution<>NEW.execution BEGIN
  DELETE FROM usage_execution WHERE id=OLD.execution AND NOT EXISTS(SELECT 1 FROM usage_alias WHERE execution=OLD.execution);
END;
CREATE TABLE codex_history_day(
  source_id TEXT NOT NULL REFERENCES usage_source(source_id) ON DELETE CASCADE,
  day INTEGER NOT NULL, data BLOB NOT NULL, PRIMARY KEY(source_id,day)
) WITHOUT ROWID, STRICT;
`;

export function packState(value: string): string {
  if (value.length < 2048) return value;
  const encoded = JSON.stringify({ deflateV1: deflateRawSync(value,{level:1}).toString('base64') });
  return encoded.length < value.length ? encoded : value;
}

export function unpackState(value: string): string {
  if (!value.startsWith('{"deflateV1":"')) return value;
  return inflateRawSync(Buffer.from(JSON.parse(value).deflateV1,'base64'),{maxOutputLength:128*1024*1024}).toString();
}

export function migrateStorage(db: DatabaseSync): void {
  db.exec(`ALTER TABLE usage_identity RENAME TO identity_v7;
    ${storageSchema}
    INSERT INTO usage_execution(provider,source_id,request_id,timestamp_ms,origin_id,fingerprint)
      SELECT DISTINCT provider,source_id,request_id,timestamp_ms,origin_id,fingerprint FROM identity_v7;
    INSERT INTO usage_alias SELECT i.provider,i.identity_key,e.id FROM identity_v7 i
      JOIN usage_execution e USING(provider,source_id,request_id,timestamp_ms,origin_id,fingerprint);`);
  const check = db.prepare('SELECT (SELECT count(*) FROM identity_v7)=(SELECT count(*) FROM usage_alias) AS ok').get();
  if (!check?.ok) throw Error('Identity migration count mismatch');
  db.exec('DROP TABLE identity_v7');
  for (const [table,column] of [['usage_source','checkpoint_json'],['usage_session_hot','payload_json']]) {
    const write = db.prepare(`UPDATE ${table} SET ${column}=? WHERE source_id=?`);
    const read = db.prepare(`SELECT ${column} AS value FROM ${table} WHERE source_id=?`);
    for (const {source_id} of db.prepare(`SELECT source_id FROM ${table} WHERE provider='claude'`).all()) {
      const value = String(read.get(source_id)!.value);
      const packed = packState(value);
      if (unpackState(packed) !== value) throw Error('Checkpoint round trip failed');
      if (packed !== value) write.run(packed,source_id);
    }
  }
  db.exec('PRAGMA user_version=8');
}

// Only rotate verified snapshots owned by this migration. Never touch manual copies.
export function snapshotBeforeUpgrade(db: DatabaseSync, file: string, version: number) {
  const dir = path.join(path.dirname(file),path.basename(file)+'.migrations');
  fs.mkdirSync(dir,{recursive:true});
  const name = 'v'+version+'-'+Date.now()+'.sqlite';
  const target = path.join(dir,name);
  db.prepare('VACUUM INTO ?').run(target);
  const copy = new DatabaseSync(target,{readOnly:true});
  try {
    if (copy.prepare('PRAGMA quick_check').get()?.quick_check !== 'ok') throw Error('Invalid upgrade backup');
  } finally { copy.close(); }
  fs.writeFileSync(target+'.verified','ok',{flag:'wx'});
  const snapshots = fs.readdirSync(dir).filter(n=>/^v\d+-\d{13}\.sqlite$/.test(n) && fs.existsSync(path.join(dir,n+'.verified')))
    .sort((a,b)=>b.split('-')[1].localeCompare(a.split('-')[1]));
  for (const old of snapshots.slice(3)) {
    if (old === name) continue;
    try { fs.unlinkSync(path.join(dir,old)); fs.unlinkSync(path.join(dir,old+'.verified')); } catch { /* Retry next migration. */ }
  }
}
