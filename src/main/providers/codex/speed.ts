import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { CodexSpeed } from '../../../shared/cycleReport';
import { CODEX_SESSIONS_DIR } from './paths';

export function codexSpeed(tier: unknown): CodexSpeed | undefined {
  switch (tier) {
    case 'default': case 'standard': return 'Standard';
    case 'priority': case 'fast': return 'Fast';
    case 'ultrafast': return 'Ultrafast';
  }
}

// feedback_tags reports the requested tier. Feature flags only indicate availability.
export function turnSpeeds(thread: string, file = join(CODEX_SESSIONS_DIR, '..', 'logs_2.sqlite')) {
  const speeds = new Map<string, CodexSpeed | undefined>();
  if (!thread) return speeds;
  try {
    const db = new DatabaseSync(file, { readOnly: true });
    try {
      const rows = db.prepare(
        "SELECT feedback_log_body AS body FROM logs WHERE thread_id=? AND target='feedback_tags' AND instr(feedback_log_body, ' tags_json=')>0 AND instr(feedback_log_body, 'service_tier')>0"
      );
      for (const { body } of rows.iterate(thread)) {
        if (typeof body !== 'string') continue;
        const turn = /\bturn\.id="?([\w-]+)/.exec(body)?.[1];
        if (!turn) continue;
        const tags = body.slice(body.lastIndexOf(' tags_json=') + ' tags_json='.length);
        const speed = codexSpeed(/"service_tier"\s*:\s*"([^"]+)"/.exec(tags)?.[1]);
        // Never assign a single tier to conflicting requests in the same turn.
        speeds.set(turn, speeds.has(turn) && speeds.get(turn) !== speed ? undefined : speed);
      }
    } finally {
      db.close();
    }
  } catch {
    // Logs rotate independently of rollouts and may be absent or locked.
    speeds.clear();
  }
  return speeds;
}
