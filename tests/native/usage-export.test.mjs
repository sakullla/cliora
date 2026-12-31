import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  USAGE_ESTIMATE_DISCLAIMER_EN,
  USAGE_ESTIMATE_DISCLAIMER_ZH,
  buildUsageCsvExport,
  buildUsageJsonExport,
  exportCacheHitRate,
  suggestedUsageExportFilename,
} from '../../src/features/records/usageExport.ts';

function sampleReport() {
  const baseTotals = {
    requests: 12,
    usageRecords: 12,
    unknownRequestRecords: 0,
    unknownTokenRecords: 0,
    sessions: 3,
    input: 1000,
    cacheRead: 3000,
    cacheWrite: 0,
    output: 500,
    total: 4500,
    cost: 0.1234,
    unpricedTokens: 0,
    nativeCostUsd: null,
    nativeUsage: [],
  };
  return {
    generatedAt: Date.UTC(2026, 11, 31, 4, 0, 0),
    from: Date.UTC(2026, 11, 1, 0, 0, 0),
    to: Date.UTC(2026, 11, 31, 23, 59, 59),
    bucket: 'day',
    currency: 'USD',
    totals: baseTotals,
    previous: null,
    timeline: [
      {
        start: Date.UTC(2026, 11, 30, 0, 0, 0),
        end: Date.UTC(2026, 11, 31, 0, 0, 0),
        totals: { ...baseTotals, requests: 5, sessions: 1, input: 400, cacheRead: 1600, output: 200, total: 2200, cost: 0.05 },
      },
      {
        start: Date.UTC(2026, 11, 31, 0, 0, 0),
        end: Date.UTC(2027, 0, 1, 0, 0, 0),
        totals: { ...baseTotals, requests: 7, sessions: 2, input: 600, cacheRead: 1400, output: 300, total: 2300, cost: null, unpricedTokens: 2300 },
      },
    ],
    byTool: [
      { key: 'codex', label: 'codex', toolId: 'codex', model: null, projectId: null, priced: true, totals: baseTotals },
    ],
    byModel: [
      { key: 'codex:gpt-5', label: 'gpt-5', toolId: 'codex', model: 'gpt-5', projectId: null, priced: true, totals: baseTotals },
    ],
    byProject: [
      { key: 'proj-1', label: 'Cliora, "Main"', toolId: null, model: null, projectId: 'proj-1', priced: true, totals: baseTotals },
    ],
    topSessions: [
      {
        id: 'sess-1',
        toolId: 'codex',
        title: '=SUM(A1:A5) fix password=SuperSecret999',
        model: 'gpt-5',
        updatedAt: Date.UTC(2026, 11, 31, 3, 30, 0),
        totals: baseTotals,
      },
    ],
    models: ['gpt-5'],
    untimedRequests: 1,
    duplicateRequests: 2,
    partialSessions: 0,
    staleSessions: 0,
    mixedCurrency: false,
    latestEventAt: Date.UTC(2026, 11, 31, 3, 30, 0),
    priceSources: ['codex / gpt-5 · published'],
    scans: [],
  };
}

function parseCsvLine(line) {
  const cells = [];
  let current = '';
  let inQuotes = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (inQuotes) {
      if (ch === '"' && line[i + 1] === '"') {
        current += '"';
        i += 1;
      } else if (ch === '"') {
        inQuotes = false;
      } else {
        current += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      cells.push(current);
      current = '';
    } else {
      current += ch;
    }
  }
  cells.push(current);
  return cells;
}

test('buildUsageJsonExport outputs complete metrics, estimate disclaimer, and masks plaintext secrets', () => {
  const report = sampleReport();
  const jsonText = buildUsageJsonExport(report, {
    locale: 'zh',
    exportedAtMs: Date.UTC(2026, 11, 31, 5, 0, 0),
    filters: { range: '30', rangeLabel: '近 30 天', toolId: 'codex', search: 'token=SecretToken1234', favoriteOnly: true },
    toolNames: { codex: 'Codex' },
    projectNames: { 'proj-1': 'Cliora, "Main"' },
  });
  const parsed = JSON.parse(jsonText);

  assert.equal(parsed.schemaVersion, 1);
  assert.equal(parsed.isEstimate, true);
  assert.equal(parsed.disclaimer, USAGE_ESTIMATE_DISCLAIMER_ZH);
  assert.equal(parsed.currency, 'USD');
  assert.equal(parsed.totals.totalTokens, 4500);
  assert.equal(parsed.totals.inputTokens, 1000);
  assert.equal(parsed.totals.cacheReadTokens, 3000);
  assert.equal(parsed.totals.outputTokens, 500);
  assert.equal(parsed.totals.cacheHitRate, 0.75);
  assert.equal(parsed.totals.estimatedCost, 0.1234);

  // Unpriced bucket keeps cost as null, never coerced to 0.
  assert.equal(parsed.timeline[1].estimatedCost, null);
  assert.equal(parsed.timeline[1].unpricedTokens, 2300);

  // Breakdowns resolve tool & project names.
  assert.equal(parsed.byTool[0].label, 'Codex');
  assert.equal(parsed.byModel[0].model, 'gpt-5');
  assert.equal(parsed.byProject[0].label, 'Cliora, "Main"');

  // Plaintext credentials in session titles and search filters are masked.
  assert.doesNotMatch(jsonText, /SuperSecret999/);
  assert.doesNotMatch(jsonText, /SecretToken1234/);
});

test('buildUsageCsvExport emits uniform RFC 4180 rows, estimate notice, formula protection, and unpriced blanks', () => {
  const report = sampleReport();
  const csv = buildUsageCsvExport(report, {
    locale: 'en',
    bom: true,
    exportedAtMs: Date.UTC(2026, 11, 31, 5, 0, 0),
    filters: { rangeLabel: 'Last 30 days' },
    toolNames: { codex: 'Codex' },
  });

  assert.equal(csv.startsWith('\uFEFF'), true);
  const rawLines = csv.slice(1).trim().split('\r\n');
  const header = parseCsvLine(rawLines[0]);
  assert.equal(header.length, 19);

  const rows = rawLines.slice(1).map(parseCsvLine);
  for (const row of rows) {
    assert.equal(row.length, header.length, `row column count mismatch: ${row.join(',')}`);
  }

  const metaRow = rows.find((r) => r[0] === 'metadata');
  assert.ok(metaRow);
  assert.equal(metaRow[17], 'true');
  assert.equal(metaRow[18], USAGE_ESTIMATE_DISCLAIMER_EN);

  const summaryRow = rows.find((r) => r[0] === 'summary');
  assert.ok(summaryRow);
  assert.equal(summaryRow[12], '4500');
  assert.equal(summaryRow[13], '75.00%');
  assert.equal(summaryRow[14], '0.1234');

  // Unpriced timeline row must leave estimated_cost empty rather than '0'.
  const timelineRows = rows.filter((r) => r[0] === 'timeline');
  assert.equal(timelineRows.length, 2);
  assert.equal(timelineRows[1][14], '');
  assert.equal(timelineRows[1][16], '2300');

  // Project name containing comma and quotes round-trips cleanly.
  const projectRow = rows.find((r) => r[0] === 'by_project');
  assert.equal(projectRow?.[2], 'Cliora, "Main"');

  // Formula-like top session title is neutralized and secret is masked.
  const sessionRow = rows.find((r) => r[0] === 'top_session');
  assert.ok(sessionRow?.[2].startsWith("'=SUM("));
  assert.doesNotMatch(csv, /SuperSecret999/);
});

test('exportCacheHitRate handles unknown tokens and zero prompt tokens without NaN', () => {
  assert.equal(exportCacheHitRate({ usageRecords: 2, unknownTokenRecords: 2, requests: 0, unknownRequestRecords: 0, sessions: 1, input: 0, cacheRead: 0, cacheWrite: 0, output: 0, total: 0, cost: null, unpricedTokens: 0 }), null);
  assert.equal(exportCacheHitRate({ usageRecords: 0, unknownTokenRecords: 0, requests: 0, unknownRequestRecords: 0, sessions: 0, input: 0, cacheRead: 0, cacheWrite: 0, output: 0, total: 0, cost: null, unpricedTokens: 0 }), null);
  assert.equal(exportCacheHitRate({ usageRecords: 1, unknownTokenRecords: 0, requests: 1, unknownRequestRecords: 0, sessions: 1, input: 200, cacheRead: 800, cacheWrite: 0, output: 100, total: 1100, cost: 0.01, unpricedTokens: 0 }), 0.8);
  assert.equal(suggestedUsageExportFilename('csv', Date.UTC(2026, 11, 31, 12, 0, 0)), 'cliora-usage-2026-12-31.csv');
  assert.equal(suggestedUsageExportFilename('json', Date.UTC(2026, 11, 31, 12, 0, 0)), 'cliora-usage-2026-12-31.json');
});

test('usage exports mask metadata and keep spreadsheet formulas inert even after whitespace', () => {
  const report = sampleReport();
  const secret = 'sk-proj-exportCanary1234567890123456789';
  report.priceSources = [{ source: secret }];
  report.byModel[0].key = '  =CMD()';
  report.byModel[0].model = secret;
  report.totals.nativeUsage.push({ unit: secret, value: 2 });
  report.topSessions[0].id = secret;
  const ctx = { filters: { model: secret, rangeLabel: secret }, toolNames: { codex: secret } };
  const json = buildUsageJsonExport(report, ctx);
  const csv = buildUsageCsvExport(report, ctx);
  assert.ok(!json.includes(secret));
  assert.ok(!csv.includes(secret));
  assert.ok(csv.includes("by_model,'  =CMD(),"));
  assert.equal(JSON.parse(json).totals.nativeUsage[0].value, 2);
});
