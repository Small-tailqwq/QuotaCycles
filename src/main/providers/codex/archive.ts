import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import { pipeline } from 'node:stream/promises';
import { createZstdDecompress } from 'node:zlib';
import type { UsageSourceScanPlan } from '../../usageIndex';
import { resolveFileScan, type FileScanStart } from '../shared/fileCheckpoint';

export function isCodexArchive(filePath: string): boolean {
  return /\.jsonl\.zst$/i.test(filePath);
}

// Keep the physical version for cache invalidation, but fingerprint and count
// bytes in decoded JSONL space. Compression alone must not rebase a session.
async function inflate(file: string, consume: (chunk: Buffer) => void): Promise<void> {
  await pipeline(
    fs.createReadStream(file, { highWaterMark: 256 * 1024 }),
    createZstdDecompress({ chunkSize: 256 * 1024 }),
    async chunks => { for await (const chunk of chunks) consume(chunk); },
  );
}

export async function beginArchiveScan(
  file: string, plan: UsageSourceScanPlan, now: number, boundary?: number,
  onValidationBytesRead?: (n: number) => void,
): Promise<FileScanStart> {
  const stat = fs.statSync(file);
  const { size, mtimeMs } = plan.source.version;
  if (!stat.size || (size != null && size !== stat.size) || (mtimeMs != null && mtimeMs !== stat.mtimeMs)) {
    throw new Error('Codex archive changed before scanning');
  }
  const committed = plan.checkpoint?.byteOffset ?? 0;
  let end = boundary ?? Number.MAX_SAFE_INTEGER;
  const prefix = createHash('sha256');
  if (committed > 0) {
    let decoded = 0;
    await inflate(file, chunk => {
      const n = Math.min(committed - decoded, chunk.length);
      if (n > 0) {
        prefix.update(chunk.subarray(0, n));
        onValidationBytesRead?.(n);
      }
      decoded += chunk.length;
    });
    end = Math.min(decoded, end);
  }
  return resolveFileScan(plan, now, end, () => prefix.digest('hex'));
}

export async function scanArchiveLines(
  file: string, start: FileScanStart, onLine: (line: string, next: number) => void,
  onPayloadBytesRead?: (bytes: number) => void,
): Promise<{ byteOffset: number; fingerprint: string }> {
  const before = fs.statSync(file);
  const hash = createHash('sha256');
  let offset = 0;
  let parts: Buffer[] = [];
  let length = 0;
  let oversized = false;
  // An inline image can be much larger than a usage event. Bound buffering
  // even when that record spans many compressed blocks.
  function add(part: Buffer): void {
    if (!part.length || oversized) return;
    length += part.length;
    if (length > 8 * 1024 * 1024) {
      oversized = true;
      parts = [];
    } else {
      parts.push(part);
    }
  }
  function emit(at: number, tail = false): void {
    if (!oversized && length) {
      const bytes = parts.length === 1 ? parts[0] : Buffer.concat(parts, length);
      const line = bytes.toString('utf8').trimEnd();
      if (line) {
        if (tail) {
          try { JSON.parse(line); } catch { throw new Error('Incomplete Codex archive record'); }
        }
        onLine(line, at);
      }
    }
    parts = [];
    length = 0;
    oversized = false;
  }
  await inflate(file, chunk => {
    if (offset >= start.endOffset) return;
    const data = chunk.subarray(0, start.endOffset - offset);
    hash.update(data);
    let pos = Math.max(0, start.startOffset - offset);
    if (pos < data.length) onPayloadBytesRead?.(data.length - pos);
    while (pos < data.length) {
      const newline = data.indexOf(10, pos);
      if (newline < 0) {
        add(data.subarray(pos));
        break;
      }
      add(data.subarray(pos, newline));
      emit(offset + newline + 1);
      pos = newline + 1;
    }
    offset += data.length;
  });
  emit(offset, true);
  const after = fs.statSync(file);
  if (offset < start.startOffset || before.size !== after.size || before.mtimeMs !== after.mtimeMs) {
    throw new Error('Codex archive changed during scan');
  }
  return { byteOffset: offset, fingerprint: hash.digest('hex') };
}
