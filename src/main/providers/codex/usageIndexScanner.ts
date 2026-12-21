import { codexFunctionCallCategory } from '../../activityClassifier';
import { isSafeLocalCwd } from '../../pathSafety';
import { projectKeysForCwd } from '../shared/repoContext';
import { cloneSessionSnapshot } from '../shared/sessionSnapshot';
import { scanJsonlLines } from '../shared/jsonlLineScanner';
import { extractCodexUsageLine, inferCodexModel, normalizeModel } from '../../jsonlUsageExtractor';
import {
  emptySessionSnapshot,
  type SessionSnapshot,
} from '../../jsonlTypes';
import { compositionToDelta, splitOutput } from '../../outputSplitter';
import type {
  UsageEntry,
  UsageSessionProjection,
  UsageSourceBatch,
  UsageSourceScanPlan,
  UsageSourceScanner,
} from '../../usageIndex';
import { codexSpeed, turnSpeeds } from './speed';
import { codexQuotaEntries } from './quota';
import { codexUsageDecision, newCodexAccountingState, type CodexAccountingState } from './accounting';
import { addHistoryUsage, newHistory, observeWeek, type CodexHistory } from './cycleHistory';
import { beginArchiveScan, isCodexArchive, scanArchiveLines } from './archive';
import { beginFileScan, usageTimestamp } from '../shared/fileCheckpoint';
import { validUsageRevision } from '../../usageIndex/executionIdentity';
import {
  emptyToolActivity,
  emptyToolOutput,
  TOOL_ACTIVITY_KEYS,
  type ToolActivity,
  type ToolCategory,
} from '../../../shared/breakdownTypes';

interface CodexSessionPayload extends Record<string, unknown> {
  sessionSnapshot: SessionSnapshot;
}

export interface CodexUsageIndexScannerOptions {
  logsPath?: string;
  now?: () => number;
  onPayloadBytesRead?: (byteCount: number) => void;
  onValidationBytesRead?: (byteCount: number) => void;
  endOffsetExclusive?: number;
}

interface PendingTurn {
  responseChars: number;
  toolChars: Record<ToolCategory, number>;
  toolCounts: ToolActivity;
  toolNames: Record<string, number>;
}

function newPendingTurn(): PendingTurn {
  return {
    responseChars: 0,
    toolChars: emptyToolOutput(),
    toolCounts: emptyToolActivity(),
    toolNames: {},
  };
}

function restoredSnapshot(projection: UsageSessionProjection | null): SessionSnapshot {
  const candidate = projection?.payload.sessionSnapshot as SessionSnapshot | undefined;
  if (!candidate) return emptySessionSnapshot('events');
  if (typeof candidate.rawModel !== 'string'
    || typeof candidate.modelName !== 'string'
    || !candidate.toolCounts
    || !candidate.activityBreakdown) {
    throw new Error(`Invalid Codex session projection for ${projection?.sourceId ?? 'unknown source'}`);
  }
  return cloneSessionSnapshot(candidate);
}

function asNumber(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

function parseRateLimits(
  payload: Record<string, unknown>,
  observedAt: number,
  position: number,
): SessionSnapshot['codexRateLimits'] {
  const rateLimits = payload.rate_limits as Record<string, unknown> | undefined;
  if (!rateLimits || rateLimits.limit_id && rateLimits.limit_id !== 'codex') return undefined;
  const windows: Array<{ durationMs: number; usedPct: number; resetsAt: number | null }> = [];
  for (const key of ['primary', 'secondary'] as const) {
    const window = rateLimits[key] as Record<string, unknown> | undefined;
    if (!window) continue;
    const windowMinutes = asNumber(window.window_minutes);
    const durationMs = windowMinutes === 300
      ? 5 * 60 * 60 * 1000
      : windowMinutes === 10_080
        ? 7 * 24 * 60 * 60 * 1000
        : null;
    if (durationMs == null || typeof window.used_percent !== 'number' || !Number.isFinite(window.used_percent) || window.used_percent < 0 || window.used_percent > 100) continue;
    const resetSeconds = asNumber(window.resets_at);
    windows.push({
      durationMs,
      usedPct: Math.max(0, Math.min(100, asNumber(window.used_percent))),
      resetsAt: resetSeconds > 0 ? resetSeconds * 1000 : null,
    });
  }
  return windows.length > 0
    ? { capturedAt: observedAt, position, sourceId: '', entries: codexQuotaEntries({ windows, plan: '', credits: null }) }
    : undefined;
}

function timestampMs(value: unknown, fallback: number): number {
  if (typeof value !== 'string') return fallback;
  const parsed = new Date(value).getTime();
  return Number.isFinite(parsed) ? parsed : fallback;
}

function assistantResponseChars(payload: Record<string, unknown>): number {
  if (payload.type !== 'message' || payload.role !== 'assistant' || !Array.isArray(payload.content)) return 0;
  let chars = 0;
  for (const block of payload.content) {
    const item = block as Record<string, unknown>;
    if ((item.type === 'output_text' || item.type === 'text') && typeof item.text === 'string') {
      chars += item.text.length;
    }
  }
  return chars;
}

export function createCodexUsageIndexScanner(
  filePath: string,
  options: CodexUsageIndexScannerOptions = {},
): UsageSourceScanner {
  return {
    async scan(plan: UsageSourceScanPlan): Promise<UsageSourceBatch> {
      if (plan.source.provider !== 'codex' || plan.source.kind !== 'file') {
        throw new Error('Codex scanner received an incompatible source');
      }
      const now = options.now?.() ?? Date.now();
      // Reject obsolete accounting state as a whole; replay only establishes context
      // through the retained checkpoint, it never recharges protected history.
      let checkpoint = plan.checkpoint;
      if (checkpoint?.resumeState) {
        try {
          if (JSON.parse(checkpoint.resumeState)?.accounting?.version !== 4) checkpoint = { ...checkpoint, resumeState: undefined };
        } catch { checkpoint = { ...checkpoint, resumeState: undefined }; }
      }
      const prior = plan.previousSessionProjection?.payload.codexHistory as CodexHistory | undefined;
      const history = prior ? structuredClone(prior) : newHistory();
      // Upgrade a pre-history index once. Only rebuild the projection for
      // executions already owned by this source, never charge the prefix again.
      const bootstrap = !prior && !!checkpoint?.byteOffset && !!checkpoint.resumeState;
      if (bootstrap && checkpoint) checkpoint = { ...checkpoint, resumeState: undefined };
      const packed = isCodexArchive(filePath);
      const begin = packed ? beginArchiveScan : beginFileScan;
      const start = await begin(filePath, { ...plan, checkpoint }, now, options.endOffsetExclusive, options.onValidationBytesRead);
      const resume = start.resume;
      const accounting: CodexAccountingState = resume?.accounting?.version === 4
        ? resume.accounting : newCodexAccountingState(start.generation);
      accounting.generation = start.generation;
      const snapshot = bootstrap ? emptySessionSnapshot('events') : resume?.snapshot ? cloneSessionSnapshot(resume.snapshot) : restoredSnapshot(plan.previousSessionProjection);
      let speeds: ReturnType<typeof turnSpeeds> | undefined;
      let speedTurn: string = resume?.speedTurn ?? accounting.turnId;
      let turnTier: string | undefined = resume?.turnTier;
      let rawModel = bootstrap ? snapshot.rawModel : plan.checkpoint?.rawModel ?? snapshot.rawModel;
      let pending: PendingTurn = resume?.pending ?? newPendingTurn();
      let lastValidTimestampMs = Number(resume?.lastValidTimestampMs) || 0;
      let checkpointOffset = start.startOffset;
      let lastUsageTimestamp = plan.previousSessionProjection?.updatedAt ?? 0;
      let discoveredProjectKeys: string[] | undefined;
      const entries = new Map<string, UsageEntry>();
      const speedUpdates: NonNullable<UsageSourceBatch['speedUpdates']>[number][] = [];
      const identitySeeds: NonNullable<UsageSourceBatch['identitySeeds']>[number][] = [];
      const identityLinks: NonNullable<UsageSourceBatch['identityLinks']>[number][] = [];
      const localIdentities = new Set<string>();
      const identitySource = (key: string): string | undefined => localIdentities.has(key) ? plan.source.sourceId : plan.identitySource?.(key);

      const onLine = (line: string, offsetAfterLine: number) => {
        checkpointOffset = offsetAfterLine;
        let object: Record<string, unknown>;
        try { object = JSON.parse(line); } catch { return; }
        const payload = object.payload as Record<string, unknown> | undefined;
        if (!payload) return;
        const parsedTime = typeof object.timestamp === 'string' ? Date.parse(object.timestamp) : NaN;
        if (Number.isFinite(parsedTime) && parsedTime >= 0) lastValidTimestampMs = parsedTime;
        const isPrefix = offsetAfterLine <= start.accountedOffset;
        const physicalId = 'codex:position:' + plan.source.sourceId + ':' + start.generation + ':' + offsetAfterLine;
        const decision = codexUsageDecision(accounting, object, plan.source.sourceId, physicalId,
          isPrefix ? undefined : identitySource);
        if (object.type === 'event_msg' && payload.type === 'task_started') pending = newPendingTurn();
        const observedAt = usageTimestamp(object.timestamp, lastValidTimestampMs, accounting.createdMs, start.fallbackTimestampMs);
        if (object.type === 'session_meta' && typeof payload.model_provider === 'string') {
          history.external = !/^(openai|openai-chatgpt|chatgpt)$/i.test(payload.model_provider);
        }
        if (history.external) return;
        if (!accounting.inherited && (!isPrefix || (bootstrap && !start.rebased))) {
          observeWeek(history, payload, observedAt);
        }
        const rateLimits = parseRateLimits(payload, observedAt, offsetAfterLine);
        if (rateLimits && (!snapshot.codexRateLimits || rateLimits.capturedAt > snapshot.codexRateLimits.capturedAt
          || rateLimits.capturedAt === snapshot.codexRateLimits.capturedAt && rateLimits.position >= snapshot.codexRateLimits.position)) {
          snapshot.codexRateLimits = rateLimits;
        }
        if (typeof payload.cwd === 'string' && isSafeLocalCwd(payload.cwd)) discoveredProjectKeys = projectKeysForCwd(payload.cwd);
        if (object.type === 'session_meta' || object.type === 'turn_context'
          || object.type === 'event_msg' && payload.type === 'task_started') {
          const nextTurn = typeof payload.turn_id === 'string' ? payload.turn_id : accounting.turnId;
          if (object.type !== 'turn_context' || nextTurn !== speedTurn) turnTier = undefined;
          speedTurn = nextTurn;
          if (typeof payload.service_tier === 'string') turnTier = payload.service_tier;
          rawModel = inferCodexModel(payload) || rawModel;
          return;
        }
        if (object.type === 'response_item') {
          if (accounting.inherited) return;
          if ((payload.type === 'function_call' || payload.type === 'custom_tool_call') && typeof payload.name === 'string') {
            const category = codexFunctionCallCategory(payload.name, payload.arguments);
            pending.toolChars[category] += String(payload.arguments ?? '').length + payload.name.length;
            pending.toolCounts[category] += 1;
            if (Object.keys(pending.toolNames).length < 128 || payload.name in pending.toolNames) {
              pending.toolNames[payload.name] = (pending.toolNames[payload.name] ?? 0) + 1;
            }
          } else pending.responseChars += assistantResponseChars(payload);
          return;
        }
        if (!decision) return;
        const turn = typeof payload.turn_id === 'string' ? payload.turn_id : speedTurn;
        const tier = payload.service_tier ?? (turn === speedTurn ? turnTier : undefined);
        const resolveSpeed = () => tier != null ? codexSpeed(tier) : turn
          ? (speeds ??= turnSpeeds(accounting.sessionId, options.logsPath)).get(turn) : undefined;
        if (bootstrap && isPrefix && !start.rebased) {
          if (decision.kind !== 'alias') {
            const item = extractCodexUsageLine(physicalId, line, observedAt, rawModel, decision.usage);
            if (item) {
              rawModel = item.rawModel;
              if (!localIdentities.has(decision.identityKey) && plan.identitySource?.(decision.identityKey) === plan.source.sourceId) {
                const known = plan.previousSessionProjection?.payload.priorSpeeds as Record<string, UsageEntry['speed']> | undefined;
                const stored = known?.[decision.requestId];
                const speed = stored ?? resolveSpeed();
                if (!stored && speed) speedUpdates.push({requestId:decision.requestId,speed});
                addHistoryUsage(history, { ...item.entry, speed });
              }
            }
            for (const key of [decision.identityKey, decision.responseKey, decision.observationKey]) {
              if (key) localIdentities.add(key);
            }
            pending = newPendingTurn();
          }
          return;
        }
        if (decision.kind === 'alias') {
          for (const alias of new Set([decision.observationKey, decision.responseKey].filter((key): key is string => !!key && key !== decision.identityKey))) {
            identityLinks.push({ alias, target: decision.identityKey });
            if (identitySource(decision.identityKey)) localIdentities.add(alias);
          }
          return;
        }
        if (isPrefix) {
          for (const key of [decision.identityKey, decision.observationKey, decision.responseKey].filter((key): key is string => !!key)) {
            identitySeeds.push({ key, requestId: decision.requestId, timestampMs: observedAt });
            localIdentities.add(key);
          }
          pending = newPendingTurn();
          return;
        }
        const extracted = extractCodexUsageLine(physicalId, line, observedAt, rawModel, decision.usage);
        if (!extracted) return;
        rawModel = extracted.rawModel;
        const breakdown = compositionToDelta(splitOutput({ thinkingChars: 0,
          responseChars: pending.responseChars, toolChars: pending.toolChars,
        }, extracted.entry.outputTokens, extracted.reasoningOutputTokens));
        for (const key of TOOL_ACTIVITY_KEYS) breakdown[key] = pending.toolCounts[key];
        const speed = resolveSpeed();
        const entry: UsageEntry = { ...extracted.entry, provider: 'codex', ...(speed ? { speed } : turn && tier == null ? { speedTurn: turn } : {}), requestId: decision.requestId,
          identityKey: decision.identityKey, identityOrigin: decision.identityOrigin,
          identityAliases: [decision.observationKey, decision.responseKey].filter((key): key is string => !!key), breakdown };
        const previous = entries.get(entry.requestId);
        if (previous) {
          if (!validUsageRevision(entry, previous, { sourceId: plan.source.sourceId, requestId: previous.requestId,
            timestampMs: previous.timestampMs, originId: previous.identityOrigin ?? '', fingerprint: '' })) return;
          entry.timestampMs = previous.timestampMs;
        }
        entries.set(entry.requestId, entry);
        for (const key of [entry.identityKey, ...(entry.identityAliases ?? [])]) if (key) localIdentities.add(key);
        snapshot.rawModel = rawModel;
        snapshot.modelName = normalizeModel(rawModel);
        snapshot.latestInputTokens = entry.inputTokens;
        snapshot.latestCacheCreationTokens = entry.cacheCreationTokens;
        snapshot.latestCacheReadTokens = entry.cacheReadTokens;
        if (extracted.contextMax) snapshot.contextMax = extracted.contextMax;
        for (const [name, count] of Object.entries(pending.toolNames)) {
          if (Object.keys(snapshot.toolCounts).length < 128 || name in snapshot.toolCounts) {
            snapshot.toolCounts[name] = (snapshot.toolCounts[name] ?? 0) + count;
          }
        }
        for (const key of TOOL_ACTIVITY_KEYS) snapshot.activityBreakdown[key] += pending.toolCounts[key];
        pending = newPendingTurn();
        lastUsageTimestamp = Math.max(lastUsageTimestamp, entry.timestampMs);
      };

      let fingerprint: string;
      if (packed) {
        const result = await scanArchiveLines(filePath, start, onLine, options.onPayloadBytesRead);
        checkpointOffset = result.byteOffset;
        fingerprint = result.fingerprint;
      } else {
        await scanJsonlLines(filePath, start.startOffset, options.onPayloadBytesRead, onLine, start.endOffset, start.hash);
        fingerprint = start.hash.digest('hex');
      }

      return {
        checkpoint: { byteOffset: checkpointOffset, fingerprint,
          generation: start.generation, fallbackTimestampMs: start.fallbackTimestampMs,
          resumeState: JSON.stringify({ version: 2, accounting, snapshot, pending, speedTurn, turnTier, lastValidTimestampMs }),
          ...(rawModel ? { rawModel } : {}) },
        entries: [...entries.values()], identitySeeds, identityLinks, ...(speedUpdates.length ? {speedUpdates} : {}),
        ...(start.rebased ? { rebased: true } : {}),
        ...(plan.mode === 'rebuild' ? { rebuildCoverage: { kind: 'full' as const } } : {}),
        ...(discoveredProjectKeys ? { projectKeys: discoveredProjectKeys } : {}),
        sessionProjection: { sourceId: plan.source.sourceId, provider: 'codex',
          updatedAt: lastUsageTimestamp || start.fallbackTimestampMs,
          byteSize: plan.source.version.size ?? checkpointOffset, payload: { sessionSnapshot: snapshot, codexHistory: history } },
      };
    },
  };
}
