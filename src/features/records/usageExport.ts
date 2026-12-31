import type { UsageGroup, UsageReport, UsageTotals } from '../../types/history';
import { maskPlainSecrets } from '../prompts/plainSecrets.ts';

export type UsageExportLocale = 'zh' | 'en';

export type UsageExportFilters = {
  range?: string | null;
  rangeLabel?: string | null;
  toolId?: string | null;
  model?: string | null;
  projectId?: string | null;
  search?: string | null;
  favoriteOnly?: boolean;
};

export type UsageExportContext = {
  locale?: UsageExportLocale;
  exportedAtMs?: number;
  filters?: UsageExportFilters;
  toolNames?: Readonly<Record<string, string>>;
  projectNames?: Readonly<Record<string, string>>;
  /** Prepend UTF-8 BOM for CSV so spreadsheet apps open Chinese labels cleanly. */
  bom?: boolean;
};

export const USAGE_ESTIMATE_DISCLAIMER_ZH =
  '估算数据声明：本报表基于本机已索引的 CLI 会话日志统计生成，费用按公开或自定义单价估算，不代表官方账单或结算凭证；未定价 Token 与未知记录保持独立标注，绝不归零。';

export const USAGE_ESTIMATE_DISCLAIMER_EN =
  'Estimate notice: This report is generated from locally indexed CLI logs. Costs are estimates calculated from published or custom rates and are not billing statements. Unpriced tokens and unknown records remain distinct rather than zeroed.';

export function usageEstimateDisclaimer(locale: UsageExportLocale = 'zh'): string {
  return locale === 'en' ? USAGE_ESTIMATE_DISCLAIMER_EN : USAGE_ESTIMATE_DISCLAIMER_ZH;
}

/** Pure cache hit rate (prompt tokens served from cache), or null when unknown/zero prompt tokens. */
export function exportCacheHitRate(totals: UsageTotals): number | null {
  if (totals.usageRecords > 0 && (totals.unknownTokenRecords ?? 0) >= totals.usageRecords) {
    return null;
  }
  const prompt = totals.input + totals.cacheRead + totals.cacheWrite;
  if (prompt <= 0) return null;
  return totals.cacheRead / prompt;
}

function isoOrNull(ms: number | null | undefined): string | null {
  if (ms === null || ms === undefined || !Number.isFinite(ms)) return null;
  return new Date(ms).toISOString();
}

function sanitizeText(value: string | null | undefined): string {
  if (!value) return '';
  return maskPlainSecrets(value).text;
}

function resolveToolName(toolId: string | null | undefined, map?: Readonly<Record<string, string>>): string {
  if (!toolId) return '';
  return map?.[toolId] ?? toolId;
}

function resolveProjectName(projectId: string | null | undefined, fallbackLabel: string, map?: Readonly<Record<string, string>>): string {
  if (!projectId) return fallbackLabel;
  return map?.[projectId] ?? fallbackLabel;
}

function formatRatePercent(rate: number | null): string {
  if (rate === null || !Number.isFinite(rate)) return '';
  return `${(rate * 100).toFixed(2)}%`;
}

function formatCostCell(cost: number | null | undefined): string {
  if (cost === null || cost === undefined || !Number.isFinite(cost)) return '';
  return cost.toFixed(6).replace(/\.?0+$/, '');
}

/**
 * Neutralize spreadsheet formula injection (`=`, `+`, `-`, `@`, tab, CR) on untrusted text cells
 * while preserving ordinary numeric strings.
 */
function guardSpreadsheetFormula(text: string): string {
  if (!text) return '';
  if (/^\s*[=+\-@\t\r\n]/.test(text)) {
    return `'${text}`;
  }
  return text;
}

function csvCell(value: string | number | boolean | null | undefined, untrustedText = false): string {
  if (value === null || value === undefined) return '';
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : '';
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  const safe = untrustedText ? guardSpreadsheetFormula(sanitizeText(value)) : value;
  if (/[",\r\n]/.test(safe)) {
    return `"${safe.replaceAll('"', '""')}"`;
  }
  return safe;
}

function csvRow(cells: Array<{ v: string | number | boolean | null | undefined; untrusted?: boolean }>): string {
  return cells.map((cell) => csvCell(cell.v, cell.untrusted)).join(',');
}

function serializeTotals(totals: UsageTotals) {
  return {
    sessions: totals.sessions,
    requests: totals.requests,
    usageRecords: totals.usageRecords,
    unknownRequestRecords: totals.unknownRequestRecords,
    unknownTokenRecords: totals.unknownTokenRecords ?? 0,
    inputTokens: totals.input,
    cacheReadTokens: totals.cacheRead,
    cacheWriteTokens: totals.cacheWrite,
    outputTokens: totals.output,
    totalTokens: totals.total,
    cacheHitRate: exportCacheHitRate(totals),
    estimatedCost: totals.cost,
    nativeCostUsd: totals.nativeCostUsd ?? null,
    unpricedTokens: totals.unpricedTokens,
    nativeUsage: totals.nativeUsage ?? [],
  };
}

/** Builds a structured JSON usage report including estimate disclaimer and full breakdowns. */
export function buildUsageJsonExport(report: UsageReport, ctx: UsageExportContext = {}): string {
  const locale = ctx.locale ?? 'zh';
  const exportedAtMs = ctx.exportedAtMs ?? Date.now();
  const disclaimer = usageEstimateDisclaimer(locale);
  const filters = ctx.filters
    ? {
        range: ctx.filters.range ?? null,
        rangeLabel: ctx.filters.rangeLabel ?? null,
        toolId: ctx.filters.toolId ?? null,
        toolName: ctx.filters.toolId ? resolveToolName(ctx.filters.toolId, ctx.toolNames) : null,
        model: ctx.filters.model ?? null,
        projectId: ctx.filters.projectId ?? null,
        search: ctx.filters.search || null,
        favoriteOnly: Boolean(ctx.filters.favoriteOnly),
      }
    : null;

  const mapGroup = (group: UsageGroup, kind: 'tool' | 'model' | 'project') => ({
    key: group.key,
    label:
      kind === 'tool'
        ? resolveToolName(group.toolId ?? group.label, ctx.toolNames)
        : kind === 'project'
          ? resolveProjectName(group.projectId, group.label, ctx.projectNames)
          : group.label,
    toolId: group.toolId,
    toolName: group.toolId ? resolveToolName(group.toolId, ctx.toolNames) : null,
    model: group.model,
    projectId: group.projectId,
    priced: group.priced,
    ...serializeTotals(group.totals),
  });

  const payload = {
    schemaVersion: 1,
    isEstimate: true,
    disclaimer,
    exportedAt: isoOrNull(exportedAtMs),
    generatedAt: isoOrNull(report.generatedAt),
    currency: report.currency,
    bucket: report.bucket,
    range: {
      from: isoOrNull(report.from),
      to: isoOrNull(report.to),
      label: ctx.filters?.rangeLabel ?? null,
    },
    filters,
    dataBoundaries: {
      untimedRequests: report.untimedRequests,
      duplicateRequests: report.duplicateRequests,
      partialSessions: report.partialSessions,
      staleSessions: report.staleSessions,
      mixedCurrency: report.mixedCurrency,
      unpricedTokens: report.totals.unpricedTokens,
      unknownTokenRecords: report.totals.unknownTokenRecords ?? 0,
      unknownRequestRecords: report.totals.unknownRequestRecords,
    },
    totals: serializeTotals(report.totals),
    timeline: report.timeline.map((bucket) => ({
      start: bucket.start,
      end: bucket.end,
      startIso: isoOrNull(bucket.start),
      endIso: isoOrNull(bucket.end),
      ...serializeTotals(bucket.totals),
    })),
    byTool: report.byTool.map((row) => mapGroup(row, 'tool')),
    byModel: report.byModel.map((row) => mapGroup(row, 'model')),
    byProject: report.byProject.map((row) => mapGroup(row, 'project')),
    topSessions: report.topSessions.map((session) => ({
      id: session.id,
      toolId: session.toolId,
      toolName: resolveToolName(session.toolId, ctx.toolNames),
      title: session.title,
      model: session.model,
      updatedAt: isoOrNull(session.updatedAt),
      ...serializeTotals(session.totals),
    })),
    priceSources: report.priceSources,
  };

  // Metadata can come from logs and user-supplied price sources too.
  return JSON.stringify(payload, (_key, value: unknown) => typeof value === 'string' ? sanitizeText(value) : value, 2);
}

const CSV_HEADERS = [
  'section',
  'period_or_key',
  'label',
  'tool',
  'model',
  'project',
  'sessions',
  'requests',
  'input_tokens',
  'cache_read_tokens',
  'cache_write_tokens',
  'output_tokens',
  'total_tokens',
  'cache_hit_rate',
  'estimated_cost',
  'currency',
  'unpriced_tokens',
  'is_estimate',
  'note',
];

function bucketPeriodText(start: number, end: number, kind: UsageReport['bucket']): string {
  const from = new Date(start);
  const pad = (n: number) => String(n).padStart(2, '0');
  const ymd = `${from.getFullYear()}-${pad(from.getMonth() + 1)}-${pad(from.getDate())}`;
  if (kind === 'hour') return `${ymd} ${pad(from.getHours())}:00`;
  if (kind === 'month') return `${from.getFullYear()}-${pad(from.getMonth() + 1)}`;
  const to = new Date(Math.max(start, end - 1));
  const toYmd = `${to.getFullYear()}-${pad(to.getMonth() + 1)}-${pad(to.getDate())}`;
  return ymd === toYmd ? ymd : `${ymd}..${toYmd}`;
}

/** Builds a flat RFC 4180 CSV usage report covering metadata, summary, timeline, breakdowns, and top sessions. */
export function buildUsageCsvExport(report: UsageReport, ctx: UsageExportContext = {}): string {
  const locale = ctx.locale ?? 'zh';
  const disclaimer = usageEstimateDisclaimer(locale);
  const exportedAtIso = isoOrNull(ctx.exportedAtMs ?? Date.now()) ?? '';
  const currency = report.currency;
  const lines: string[] = [CSV_HEADERS.join(',')];

  const filterSummary = [
    ctx.filters?.rangeLabel ? `range=${ctx.filters.rangeLabel}` : '',
    ctx.filters?.toolId ? `tool=${resolveToolName(ctx.filters.toolId, ctx.toolNames)}` : '',
    ctx.filters?.model ? `model=${ctx.filters.model}` : '',
    ctx.filters?.projectId ? `project=${ctx.filters.projectId}` : '',
    ctx.filters?.search ? `search=${ctx.filters.search}` : '',
    ctx.filters?.favoriteOnly ? 'favorite=true' : '',
  ]
    .filter(Boolean)
    .join('; ');

  // 1. Metadata & Estimate Disclaimer row
  lines.push(
    csvRow([
      { v: 'metadata' },
      { v: exportedAtIso },
      { v: filterSummary || 'all', untrusted: true },
      { v: '' },
      { v: '' },
      { v: '' },
      { v: '' },
      { v: '' },
      { v: '' },
      { v: '' },
      { v: '' },
      { v: '' },
      { v: '' },
      { v: '' },
      { v: '' },
      { v: currency, untrusted: true },
      { v: '' },
      { v: true },
      { v: disclaimer },
    ]),
  );

  // 2. Summary totals row
  lines.push(
    csvRow([
      { v: 'summary' },
      { v: `${isoOrNull(report.from) ?? ''}..${isoOrNull(report.to) ?? ''}` },
      { v: ctx.filters?.rangeLabel ?? 'summary', untrusted: true },
      { v: '' },
      { v: '' },
      { v: '' },
      { v: report.totals.sessions },
      { v: report.totals.requests },
      { v: report.totals.input },
      { v: report.totals.cacheRead },
      { v: report.totals.cacheWrite },
      { v: report.totals.output },
      { v: report.totals.total },
      { v: formatRatePercent(exportCacheHitRate(report.totals)) },
      { v: formatCostCell(report.totals.cost) },
      { v: currency, untrusted: true },
      { v: report.totals.unpricedTokens },
      { v: true },
      { v: report.mixedCurrency ? 'mixed_currency' : '' },
    ]),
  );

  // 3. Timeline buckets
  for (const bucket of report.timeline) {
    const period = bucketPeriodText(bucket.start, bucket.end, report.bucket);
    lines.push(
      csvRow([
        { v: 'timeline' },
        { v: period },
        { v: report.bucket, untrusted: true },
        { v: '' },
        { v: '' },
        { v: '' },
        { v: bucket.totals.sessions },
        { v: bucket.totals.requests },
        { v: bucket.totals.input },
        { v: bucket.totals.cacheRead },
        { v: bucket.totals.cacheWrite },
        { v: bucket.totals.output },
        { v: bucket.totals.total },
        { v: formatRatePercent(exportCacheHitRate(bucket.totals)) },
        { v: formatCostCell(bucket.totals.cost) },
        { v: currency, untrusted: true },
        { v: bucket.totals.unpricedTokens },
        { v: true },
        { v: '' },
      ]),
    );
  }

  // 4. By tool
  for (const group of report.byTool) {
    const toolLabel = resolveToolName(group.toolId ?? group.label, ctx.toolNames);
    lines.push(
      csvRow([
        { v: 'by_tool' },
        { v: group.key, untrusted: true },
        { v: toolLabel, untrusted: true },
        { v: toolLabel, untrusted: true },
        { v: '' },
        { v: '' },
        { v: group.totals.sessions },
        { v: group.totals.requests },
        { v: group.totals.input },
        { v: group.totals.cacheRead },
        { v: group.totals.cacheWrite },
        { v: group.totals.output },
        { v: group.totals.total },
        { v: formatRatePercent(exportCacheHitRate(group.totals)) },
        { v: formatCostCell(group.totals.cost) },
        { v: currency, untrusted: true },
        { v: group.totals.unpricedTokens },
        { v: true },
        { v: group.priced ? '' : 'unpriced' },
      ]),
    );
  }

  // 5. By model
  for (const group of report.byModel) {
    const toolLabel = resolveToolName(group.toolId, ctx.toolNames);
    lines.push(
      csvRow([
        { v: 'by_model' },
        { v: group.key, untrusted: true },
        { v: group.label, untrusted: true },
        { v: toolLabel, untrusted: true },
        { v: group.model ?? group.label, untrusted: true },
        { v: '' },
        { v: group.totals.sessions },
        { v: group.totals.requests },
        { v: group.totals.input },
        { v: group.totals.cacheRead },
        { v: group.totals.cacheWrite },
        { v: group.totals.output },
        { v: group.totals.total },
        { v: formatRatePercent(exportCacheHitRate(group.totals)) },
        { v: formatCostCell(group.totals.cost) },
        { v: currency, untrusted: true },
        { v: group.totals.unpricedTokens },
        { v: true },
        { v: group.priced ? '' : 'unpriced' },
      ]),
    );
  }

  // 6. By project
  for (const group of report.byProject) {
    const projectLabel = resolveProjectName(group.projectId, group.label, ctx.projectNames);
    lines.push(
      csvRow([
        { v: 'by_project' },
        { v: group.key, untrusted: true },
        { v: projectLabel, untrusted: true },
        { v: '' },
        { v: '' },
        { v: projectLabel, untrusted: true },
        { v: group.totals.sessions },
        { v: group.totals.requests },
        { v: group.totals.input },
        { v: group.totals.cacheRead },
        { v: group.totals.cacheWrite },
        { v: group.totals.output },
        { v: group.totals.total },
        { v: formatRatePercent(exportCacheHitRate(group.totals)) },
        { v: formatCostCell(group.totals.cost) },
        { v: currency, untrusted: true },
        { v: group.totals.unpricedTokens },
        { v: true },
        { v: group.priced ? '' : 'unpriced' },
      ]),
    );
  }

  // 7. Top sessions
  for (const session of report.topSessions) {
    const toolLabel = resolveToolName(session.toolId, ctx.toolNames);
    lines.push(
      csvRow([
        { v: 'top_session' },
        { v: session.id, untrusted: true },
        { v: session.title, untrusted: true },
        { v: toolLabel, untrusted: true },
        { v: session.model ?? '', untrusted: true },
        { v: '' },
        { v: session.totals.sessions },
        { v: session.totals.requests },
        { v: session.totals.input },
        { v: session.totals.cacheRead },
        { v: session.totals.cacheWrite },
        { v: session.totals.output },
        { v: session.totals.total },
        { v: formatRatePercent(exportCacheHitRate(session.totals)) },
        { v: formatCostCell(session.totals.cost) },
        { v: currency, untrusted: true },
        { v: session.totals.unpricedTokens },
        { v: true },
        { v: isoOrNull(session.updatedAt) ?? '' },
      ]),
    );
  }

  const body = `${lines.join('\r\n')}\r\n`;
  return ctx.bom === false ? body : `\uFEFF${body}`;
}

export function suggestedUsageExportFilename(format: 'csv' | 'json', nowMs = Date.now()): string {
  const date = new Date(nowMs);
  const pad = (n: number) => String(n).padStart(2, '0');
  const stamp = `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
  return `cliora-usage-${stamp}.${format}`;
}
