import type { LaunchMode, LaunchResult } from './launch';

export type HistoryMessage = { id: string; role: string; text: string; timestamp: number | null; timestampSource?: 'native' | 'turn' | 'session' | 'unknown'; kind?: 'conversation' | 'project_context' | 'environment_context' | 'agent_notification';
  /** The skill whose instructions are this whole message; its adapter reads the name from the log. */
  skillName?: string };
export type NativeUsage = { unit: string; value: number; originalValue: number | null; billable: boolean | null };
export type NativeUsageTotal = NativeUsage & { records: number; unknownOriginalRecords: number };
export type AgentKind = 'main' | 'subagent' | 'unknown';
/** Native role only. `name` stays empty when the log has none. `sessionKey` opens a child session and is not a title. */
export type UsageAttribution = { kind: AgentKind; name?: string | null; sessionKey?: string | null };
export type ChildSession = { key: string; name?: string | null; messages: HistoryMessage[]; readable: boolean; children: ChildSession[] };
export type UsageEvent = { nativeCostUsd?: number | null; nativeUsage?: NativeUsage | null; requestCount?: number | null; attributions?: UsageAttribution[]; id: string; model: string | null; timestamp: number | null; input: number | null; output: number | null; cacheRead: number | null; cacheWrite: number | null; inputIncludesCache: boolean };
export type ScanStatus = { toolId: string; scannedAt: number; sourceCount: number; failedCount: number; incomplete: boolean; detail: string };
/** A bounded, plain-text excerpt from one matching user or assistant message. */
export type HistorySearchPreview = { sessionId: string; messageId: string; before: string; hit: string; after: string };
export type HistorySession = { id: string; toolId: string; nativeId: string | null; title: string; cwd: string | null; model: string | null; projectId: string | null; startedAt: number | null; updatedAt: number | null; favorite: boolean; partial: boolean; stale: boolean; messageCount: number; usageCount: number };
/** What a record lacks to be continued; mirrors `history::ResumeBlock`. */
export type ResumeBlock = 'missing_id' | 'missing_directory' | 'source_unreadable';
export type HistoryDetail = { session: HistorySession; messages: HistoryMessage[]; usage: UsageEvent[]; children?: ChildSession[]; totals: UsageTotals; resumeReason: string | null; resumeBlock?: ResumeBlock | null; originalCwdMissing?: boolean; effectiveCwd?: string | null };
export type HistorySort = 'recent' | 'relevance';
export type HistoryFilter = { toolId?: string | null; model?: string | null; projectId?: string | null; search?: string | null; fromMs?: number | null; toMs?: number | null; favoriteOnly?: boolean; tools?: string[] | null; limit?: number | null; filePath?: string | null; sortBy?: HistorySort | null };
export type FtsBackfillProgress = {
  running: boolean;
  cancelled: boolean;
  completed: number;
  total: number;
  indexedTotal: number;
  sessionTotal: number;
  complete: boolean;
  error?: string | null;
};
export type BatchExportSkippedItem = { sessionId: string; reason: string };
export type BatchExportResult = {
  destination: string;
  format: string;
  requestedCount: number;
  exportedCount: number;
  skipped: BatchExportSkippedItem[];
  files: string[];
};
export type HistoryPrice = { toolId: string; model: string; currency: string; inputPerMillion: number; outputPerMillion: number; cacheReadPerMillion: number; cacheWritePerMillion: number; source: string; updatedAt: number };
/** Disjoint token buckets: `input` is fresh prompt tokens, never including cache. */
export type UsageTotals = { nativeCostUsd?: number | null; nativeUsage?: NativeUsageTotal[]; unknownTokenRecords?: number; requests: number; usageRecords: number; unknownRequestRecords: number; sessions: number; input: number; cacheRead: number; cacheWrite: number; output: number; total: number; cost: number | null; unpricedTokens: number };
export type UsageBucket = { start: number; end: number; totals: UsageTotals };
export type UsageGroup = { key: string; label: string; toolId: string | null; model: string | null; projectId: string | null; priced: boolean; totals: UsageTotals };
export type SessionUsage = { id: string; toolId: string; title: string; model: string | null; updatedAt: number | null; totals: UsageTotals };
export type UsageReport = {
  generatedAt: number; from: number | null; to: number | null; bucket: 'hour' | 'day' | 'month'; currency: string;
  totals: UsageTotals; previous: { from: number; to: number; totals: UsageTotals } | null; timeline: UsageBucket[];
  byModel: UsageGroup[]; byTool: UsageGroup[]; byProject: UsageGroup[]; topSessions: SessionUsage[]; models: string[];
  untimedRequests: number; duplicateRequests: number; partialSessions: number; staleSessions: number; mixedCurrency: boolean;
  latestEventAt: number | null; priceSources: string[]; scans: ScanStatus[];
};
export type ResumeMode = LaunchMode;
export type ResumeResult = LaunchResult;

export type RemoteHistorySnapshot = { availableSources?: string[]; sessions: HistorySession[]; sourceFailures: { toolId: string; message: string; remote?: import('./remote').RemoteFailure | null }[] };
