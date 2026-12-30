/**
 * Parses CLI-injected inline image markup (e.g. Codex clipboard `<image name=[Image #1] path="...">...</image>`)
 * into structured attachment chips plus clean prompt text for readable display and concise outline labels.
 * Raw mode and searches inside hidden attachment markup show the original text verbatim.
 */

export type PromptAttachment = {
  label: string;
  path: string | null;
};

export type ParsedPrompt = {
  attachments: PromptAttachment[];
  text: string;
};

// Matches `<image name=[Image #1] path="..."></image>` or self-closing `<image ... />` tags.
const IMAGE_TAG_RE = /<image\b([^>]*)>(?:[\s\S]*?<\/image>)?/gi;
const ATTR_NAME_RE = /\bname\s*=\s*(?:"([^"]*)"|'([^']*)'|(\[[^\]]*\]|[^\s>]+))/i;
const ATTR_PATH_RE = /\bpath\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i;

function cleanLabel(raw: string | undefined, index: number): string {
  const trimmed = (raw ?? '').trim().replace(/^\[|\]$/g, '').trim();
  return trimmed || `Image #${index + 1}`;
}

export function parsePromptDisplay(rawText: string): ParsedPrompt {
  if (!rawText || !/<image\b/i.test(rawText)) {
    return { attachments: [], text: rawText };
  }
  const attachments: PromptAttachment[] = [];
  const seenLabels = new Set<string>();
  let stripped = rawText.replace(IMAGE_TAG_RE, (_match, attrs: string) => {
    const nameMatch = ATTR_NAME_RE.exec(attrs);
    const pathMatch = ATTR_PATH_RE.exec(attrs);
    const label = cleanLabel(nameMatch?.[1] ?? nameMatch?.[2] ?? nameMatch?.[3], attachments.length);
    const path = (pathMatch?.[1] ?? pathMatch?.[2] ?? pathMatch?.[3] ?? '').trim() || null;
    attachments.push({ label, path });
    seenLabels.add(label.toLowerCase());
    return '\n';
  });

  // Drop redundant standalone `[Image #1]` lines that Codex emits right after `<image ...></image>`.
  if (seenLabels.size > 0) {
    stripped = stripped
      .split(/\r?\n/)
      .filter((line) => {
        const trimmed = line.trim();
        if (!trimmed) return true;
        const bracketed = /^\[([^\]]+)\]$/.exec(trimmed);
        return !(bracketed && seenLabels.has(bracketed[1].trim().toLowerCase()));
      })
      .join('\n');
  }

  const text = stripped.replace(/^\s*\n+|\n+\s*$/g, '').replace(/\n{3,}/g, '\n\n');
  return { attachments, text };
}

/** Concise one-line label for the question outline (`提问目录`), removing raw `<image ...>` boilerplate. */
export function outlinePromptSummary(rawText: string, maxLength: number, imageFallback: (count: number, firstLabel: string) => string): string {
  const parsed = parsePromptDisplay(rawText);
  const compact = parsed.text.slice(0, maxLength * 2).replace(/\s+/g, ' ').trim();
  if (!parsed.attachments.length) {
    return compact.slice(0, maxLength);
  }
  const prefix = imageFallback(parsed.attachments.length, parsed.attachments[0].label);
  if (!compact) return prefix.slice(0, maxLength);
  return `${prefix} ${compact}`.slice(0, maxLength);
}
