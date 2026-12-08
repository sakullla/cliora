import type {
  AcpAccess,
  AcpMessage,
  AcpSessionSnapshot,
  AcpTerminal,
  AcpTimelineItem,
  AcpToolCall,
} from '../../../types/acp';
import { displayPath, previewText, terminalText, visibleControls, visibleMessageText } from './acpView.ts';
import { extractChangedFiles } from './changedFilesModel.ts';
import { safeTruncatePreservingSecrets } from './acpSummary.ts';

/** Hard byte cap aligned with the Rust `acp_export_markdown` command (16 MiB). */
export const ACP_EXPORT_MAX_BYTES = 16 * 1024 * 1024;
/** Per-tool text/terminal output character cap inside an export so massive logs stay readable. */
export const ACP_EXPORT_TOOL_OUTPUT_MAX_CHARS = 8_000;

const SECRET_PLACEHOLDER_EXACT = /^\{\{cliora-secret:[0-9a-f-]+\}\}$/i;
const SENSITIVE_KEY_PATTERN = /(authorization|api[_-]?key|access[_-]?token|refresh[_-]?token|bearer|secret|password|passwd|cookie|credential|private[_-]?key)/i;
const BEARER_VALUE_PATTERN = /\b(Bearer\s+)(?!\{\{cliora-secret:[0-9a-f-]+\}\})([A-Za-z0-9._~+/=-]{8,})/gi;

export type AcpExportOptions = {
  toolName: string;
  branch?: string | null;
  includeThinking: boolean;
  includeTools: boolean;
  /** Timestamp used in the export header (defaults to `new Date()`). */
  exportedAt?: string | Date;
  /** Locale ('zh' | 'en'). Defaults to 'en'. */
  locale?: 'zh' | 'en' | string;
};

function formatTimestamp(value?: string | Date): string {
  if (typeof value === 'string' && value.trim()) return value.trim();
  const date = value instanceof Date && !Number.isNaN(value.getTime()) ? value : new Date();
  return date.toISOString();
}

/**
 * Redacts raw credential-like fields inside structured tool `rawInput` JSON while
 * preserving `{{cliora-secret:<uuid>}}` placeholders verbatim.
 */
function redactObjectSecrets(value: unknown): unknown {
  if (typeof value === 'string') {
    if (SECRET_PLACEHOLDER_EXACT.test(value.trim())) return value;
    return value.replace(BEARER_VALUE_PATTERN, '$1[REDACTED]');
  }
  if (Array.isArray(value)) return value.map(redactObjectSecrets);
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      if (SENSITIVE_KEY_PATTERN.test(key)) {
        if (typeof entry === 'string' && SECRET_PLACEHOLDER_EXACT.test(entry.trim())) {
          out[key] = entry;
        } else {
          out[key] = '[REDACTED]';
        }
      } else {
        out[key] = redactObjectSecrets(entry);
      }
    }
    return out;
  }
  return value;
}

/** Sanitizes tool raw input JSON strings without ever expanding secret placeholders. */
export function sanitizeExportToolInput(rawInput: string | null | undefined): string {
  const trimmed = (rawInput ?? '').trim();
  if (!trimmed) return '';
  try {
    const parsed = JSON.parse(trimmed);
    const cleaned = redactObjectSecrets(parsed);
    return safeTruncatePreservingSecrets(visibleControls(JSON.stringify(cleaned, null, 2)), 2_000);
  } catch {
    const masked = trimmed.replace(BEARER_VALUE_PATTERN, '$1[REDACTED]');
    return safeTruncatePreservingSecrets(visibleControls(masked), 2_000);
  }
}

/** Escapes backtick runs so embedded code/text never breaks outer Markdown fences. */
function fenceFor(content: string): string {
  let max = 2;
  for (const match of content.matchAll(/`+/g)) {
    if (match[0].length > max) max = match[0].length;
  }
  return '`'.repeat(max + 1);
}

/** Produces a safe default `.md` filename for saving an exported conversation. */
export function suggestedExportFilename(
  snapshot: Pick<AcpSessionSnapshot, 'id' | 'info'>,
  toolName: string,
  exportedAt: Date = new Date(),
): string {
  const datePart = Number.isNaN(exportedAt.getTime())
    ? 'export'
    : exportedAt.toISOString().slice(0, 10);
  const rawSlug = (snapshot.info?.title || toolName || snapshot.id || 'conversation')
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fff_-]+/gi, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 48);
  const slug = rawSlug || 'conversation';
  return `cliora-${slug}-${datePart}.md`;
}

type ExportTurn = {
  turnId: string;
  userMessages: AcpMessage[];
  thoughts: AcpMessage[];
  tools: Array<AcpToolCall | AcpAccess>;
  agentMessages: AcpMessage[];
  turnEndReason: string | null;
};

function groupTimelineIntoTurns(timeline: readonly AcpTimelineItem[]): ExportTurn[] {
  const turns: ExportTurn[] = [];
  let current: ExportTurn | null = null;

  const ensureTurn = (turnId: string) => {
    if (!current) {
      current = {
        turnId: turnId || `turn-${turns.length + 1}`,
        userMessages: [],
        thoughts: [],
        tools: [],
        agentMessages: [],
        turnEndReason: null,
      };
      turns.push(current);
    }
    return current;
  };

  for (const item of timeline) {
    if ('subagent' in item && item.subagent) continue;

    if (item.kind === 'message') {
      if (item.role === 'user') {
        current = {
          turnId: item.turnId || `turn-${turns.length + 1}`,
          userMessages: [item],
          thoughts: [],
          tools: [],
          agentMessages: [],
          turnEndReason: null,
        };
        turns.push(current);
        continue;
      }
      const turn = ensureTurn(item.turnId);
      if (item.role === 'thought') {
        turn.thoughts.push(item);
      } else if (item.role === 'agent') {
        turn.agentMessages.push(item);
      }
      continue;
    }

    if (item.kind === 'tool') {
      ensureTurn(item.turnId).tools.push(item);
      continue;
    }

    if (item.kind === 'access') {
      ensureTurn(item.turnId).tools.push(item);
      continue;
    }

    if (item.kind === 'turn' && current) {
      current.turnEndReason = item.reason;
    }
  }

  return turns;
}

function formatToolBlock(
  entry: AcpToolCall | AcpAccess,
  directory: string,
  terminalsById: ReadonlyMap<string, AcpTerminal>,
  isZh: boolean,
): string[] {
  const lines: string[] = [];
  if ('accessKind' in entry) {
    const rel = visibleControls(displayPath(directory, entry.path));
    const detail = entry.detail ? ` — \`${visibleControls(entry.detail)}\`` : '';
    lines.push(`- **${isZh ? '访问记录' : 'Access'} (${entry.accessKind} · ${entry.decision})**: \`${rel}\`${detail}`);
    if (entry.diff) {
      const diffPath = visibleControls(displayPath(directory, entry.diff.path));
      lines.push(`  - Diff: \`${diffPath}\`${entry.diff.truncated ? (isZh ? '（已截断）' : ' (truncated)') : ''}`);
    }
    return lines;
  }

  const title = visibleControls(entry.title || entry.callId);
  lines.push(`- **${title}** (\`${entry.toolKind}\` · \`${entry.status}\`)`);

  if (entry.locations?.length) {
    const locs = entry.locations
      .slice(0, 6)
      .map((loc) => `\`${visibleControls(displayPath(directory, loc.path))}${loc.line != null ? `:${loc.line}` : ''}\``)
      .join(', ');
    lines.push(`  - ${isZh ? '位置' : 'Locations'}: ${locs}`);
  }

  const sanitizedInput = sanitizeExportToolInput(entry.rawInput);
  if (sanitizedInput) {
    const fence = fenceFor(sanitizedInput);
    lines.push(`  - ${isZh ? '参数' : 'Input'}:`, '', `${fence}json`, sanitizedInput, fence);
  }

  // A result reported only in rawOutput (an MCP call's result) exports like any output.
  if (entry.output?.text.trim() && !(entry.content ?? []).some((piece) => piece.type === 'text' || piece.type === 'terminal')) {
    const body = safeTruncatePreservingSecrets(
      visibleControls(entry.output.text.trim()),
      ACP_EXPORT_TOOL_OUTPUT_MAX_CHARS,
      isZh ? '\n…（输出已截断）' : '\n... (output truncated)',
    );
    const fence = fenceFor(body);
    lines.push(`  - ${entry.output.error ? (isZh ? '错误' : 'Error') : (isZh ? '输出' : 'Output')}:`, '', `${fence}text`, body, fence);
  }

  for (const piece of entry.content ?? []) {
    if (piece.type === 'text' && piece.text.trim()) {
      const body = safeTruncatePreservingSecrets(
        visibleControls(piece.text.trim()),
        ACP_EXPORT_TOOL_OUTPUT_MAX_CHARS,
        isZh ? '\n…（输出已截断）' : '\n... (output truncated)',
      );
      const fence = fenceFor(body);
      lines.push(`  - ${isZh ? '输出' : 'Output'}:`, '', `${fence}text`, body, fence);
    } else if (piece.type === 'diff') {
      const rel = visibleControls(displayPath(directory, piece.path));
      lines.push(`  - Diff (${piece.change}): \`${rel}\`${piece.isBinary ? ' [binary]' : ''}${piece.truncated ? ' [truncated]' : ''}`);
    } else if (piece.type === 'terminal') {
      const term = terminalsById.get(piece.terminalId);
      if (term) {
        const cleaned = terminalText(term.output || '').trim();
        const header = `$ ${visibleControls(term.command)}`;
        const body = safeTruncatePreservingSecrets(
          cleaned ? `${header}\n${cleaned}` : header,
          ACP_EXPORT_TOOL_OUTPUT_MAX_CHARS,
          isZh ? '\n…（终端输出已截断）' : '\n... (terminal output truncated)',
        );
        const fence = fenceFor(body);
        lines.push(`  - ${isZh ? '终端' : 'Terminal'}:`, '', `${fence}text`, body, fence);
      } else {
        lines.push(`  - ${isZh ? '终端' : 'Terminal'}: \`${visibleControls(piece.terminalId)}\``);
      }
    } else if (piece.type === 'image' || piece.type === 'audio') {
      // Never embed binary media bytes in Markdown export.
      lines.push(`  - ${piece.type}: \`${visibleControls(piece.mimeType)}\``);
    }
  }

  return lines;
}

/**
 * Formats an ACP conversation snapshot as clean, sanitized Markdown (R9 / ADR-9).
 *
 * Security invariants:
 * - Consumes only timeline items, directory, info title, and terminal text (when tools included).
 * - Preserves `{{cliora-secret:<uuid>}}` verbatim (never expands or resolves secret values).
 * - Excludes `snapshot.diagnostics`, MCP env/headers, auth credentials, and binary media bytes.
 * - Redacts raw credential fields if encountered inside tool `rawInput` JSON.
 */
export function formatAcpMarkdown(
  snapshot: Pick<AcpSessionSnapshot, 'id' | 'directory' | 'timeline' | 'info' | 'terminals'>,
  options: AcpExportOptions,
): string {
  const isZh = (options.locale ?? 'en').toLowerCase().startsWith('zh');
  const titleText = snapshot.info?.title?.trim()
    ? previewText(snapshot.info.title)
    : isZh
      ? `${options.toolName} 对话导出`
      : `${options.toolName} Conversation Export`;
  const exportedAt = formatTimestamp(options.exportedAt);
  const directory = snapshot.directory ?? '';
  const terminalsById = new Map<string, AcpTerminal>(
    (snapshot.terminals ?? []).map((terminal) => [terminal.terminalId, terminal]),
  );

  const lines: string[] = [
    `# ${titleText}`,
    '',
    `- **${isZh ? '助手' : 'Tool'}**: ${visibleControls(options.toolName)}`,
  ];
  if (directory.trim()) {
    lines.push(`- **${isZh ? '工作目录' : 'Directory'}**: \`${visibleControls(directory.trim())}\``);
  }
  if (options.branch?.trim()) {
    lines.push(`- **${isZh ? 'Git 分支' : 'Branch'}**: \`${visibleControls(options.branch.trim())}\``);
  }
  lines.push(`- **${isZh ? '导出时间' : 'Exported At'}**: ${exportedAt}`);

  const turns = groupTimelineIntoTurns(snapshot.timeline ?? []);
  if (turns.length === 0) {
    lines.push('', isZh ? '_暂无对话内容。_' : '_No conversation messages._');
  } else {
    for (let index = 0; index < turns.length; index += 1) {
      const turn = turns[index];
      lines.push('', `## ${isZh ? `第 ${index + 1} 轮` : `Turn ${index + 1}`}`);

      if (turn.userMessages.length) {
        lines.push('', `### ${isZh ? '用户' : 'User'}`);
        for (const msg of turn.userMessages) {
          const text = visibleControls(visibleMessageText(msg)).trim();
          if (text) lines.push('', text);
          if (msg.attachments?.length) {
            const labels = msg.attachments.map((att) => `\`${visibleControls(att.name)}\` (${att.type})`).join(', ');
            lines.push('', `> ${isZh ? '附件' : 'Attachments'}: ${labels}`);
          }
        }
      }

      if (options.includeThinking && turn.thoughts.length) {
        const thoughtBody = turn.thoughts
          .map((item) => visibleControls(item.text).trim())
          .filter(Boolean)
          .join('\n\n');
        if (thoughtBody) {
          lines.push(
            '',
            `<details>`,
            `<summary>${isZh ? '思考过程' : 'Thinking'}</summary>`,
            '',
            thoughtBody,
            '',
            `</details>`,
          );
        }
      }

      if (options.includeTools && turn.tools.length) {
        lines.push(
          '',
          `<details>`,
          `<summary>${isZh ? `工具步骤（${turn.tools.length}）` : `Tool steps (${turn.tools.length})`}</summary>`,
          '',
        );
        for (const entry of turn.tools) {
          lines.push(...formatToolBlock(entry, directory, terminalsById, isZh));
        }
        lines.push('', `</details>`);
      }

      if (turn.agentMessages.length) {
        lines.push('', `### ${isZh ? '助手' : 'Assistant'}`);
        for (const msg of turn.agentMessages) {
          const text = visibleControls(msg.text).trim();
          if (text) lines.push('', text);
          if (msg.truncated) {
            lines.push('', `_${isZh ? '（部分长输出已按上限截断）' : '(output truncated to retention limit)'}_`);
          }
        }
      }

      if (turn.turnEndReason && turn.turnEndReason !== 'end_turn') {
        lines.push('', `> ${isZh ? '本轮结束状态' : 'Turn status'}: \`${turn.turnEndReason}\``);
      }
    }
  }

  const changedFiles = extractChangedFiles(snapshot.timeline ?? []);
  if (changedFiles.length) {
    lines.push('', `## ${isZh ? '变更文件清单' : 'Changed Files'}`);
    lines.push('');
    for (const file of changedFiles) {
      const rel = visibleControls(displayPath(directory, file.path));
      const stat = file.isBinary
        ? 'binary'
        : file.added > 0 || file.removed > 0
          ? `+${file.added} / -${file.removed}`
          : file.change;
      lines.push(`- \`${rel}\` — ${file.change}${stat !== file.change ? ` (${stat})` : ''}`);
    }
  }

  let output = `${lines.join('\n').replace(/\n{3,}/g, '\n\n').trim()}\n`;

  // Enforce the 16 MiB export budget cleanly without splitting secret placeholders.
  const encoder = new TextEncoder();
  if (encoder.encode(output).length > ACP_EXPORT_MAX_BYTES) {
    const suffix = isZh
      ? '\n\n<!-- 导出内容超出 16 MiB 上限，已截断 -->\n'
      : '\n\n<!-- Export exceeded 16 MiB limit and was truncated -->\n';
    const budget = ACP_EXPORT_MAX_BYTES - encoder.encode(suffix).length;
    // Binary search max char length whose UTF-8 byte length <= budget.
    let low = 0;
    let high = output.length;
    while (low < high) {
      const mid = Math.ceil((low + high) / 2);
      if (encoder.encode(output.slice(0, mid)).length <= budget) low = mid;
      else high = mid - 1;
    }
    output = safeTruncatePreservingSecrets(output, low + suffix.length, suffix);
  }

  return output;
}
