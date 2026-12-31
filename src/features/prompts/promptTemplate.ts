/**
 * Pure parser and renderer for parameterized prompt templates (R10).
 *
 * Syntax:
 *   - `{{var}}`
 *   - `{{var:default}}`
 *   - Variable names allow letters (including CJK/Unicode), digits, `_`, and `-`.
 *
 * Security boundary:
 *   - Strictly excludes the reserved `{{cliora-secret:...}}` namespace (any case)
 *     so secret references are never treated as ordinary template variables and
 *     are always preserved verbatim.
 *   - Rendering never mutates the saved prompt template string.
 */

export const RESERVED_SECRET_NAMESPACE = 'cliora-secret';

export type PromptTemplateVariable = {
  name: string;
  defaultValue: string;
  hasDefault: boolean;
  count: number;
};

/**
 * Matches `{{name}}` or `{{name:default}}` on a single line without nested braces.
 * Group 1: variable name (letters, digits, underscore, hyphen, Unicode/Chinese).
 * Group 2: optional default value after the first `:` (anything except `{`, `}`, CR, LF).
 */
const PLACEHOLDER_RE = /\{\{([\p{L}\p{N}_-]+)(?::([^{}\r\n]*))?\}\}/gu;

/** Checks whether a parsed variable name belongs to the reserved secret namespace. */
export function isReservedTemplateVariable(name: string): boolean {
  const normalized = name.trim().toLowerCase();
  return normalized === RESERVED_SECRET_NAMESPACE || normalized.startsWith(`${RESERVED_SECRET_NAMESPACE}-`);
}

/**
 * Extracts unique ordinary template variables in order of first appearance.
 * Strictly ignores `{{cliora-secret:...}}` secret references.
 */
export function parsePromptTemplateVariables(body: string): PromptTemplateVariable[] {
  if (!body || !body.includes('{{')) return [];
  const variables: PromptTemplateVariable[] = [];
  const byName = new Map<string, PromptTemplateVariable>();

  PLACEHOLDER_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = PLACEHOLDER_RE.exec(body)) !== null) {
    const name = match[1];
    if (!name || isReservedTemplateVariable(name)) continue;
    const hasDefault = match[2] !== undefined;
    const defaultValue = match[2] ?? '';
    const existing = byName.get(name);
    if (existing) {
      existing.count += 1;
      if (!existing.hasDefault && hasDefault) {
        existing.hasDefault = true;
        existing.defaultValue = defaultValue;
      }
      continue;
    }
    const variable: PromptTemplateVariable = {
      name,
      defaultValue,
      hasDefault,
      count: 1,
    };
    byName.set(name, variable);
    variables.push(variable);
  }
  return variables;
}

/** Returns true iff the template contains at least one ordinary (non-secret) variable. */
export function hasPromptTemplateVariables(body: string): boolean {
  if (!body?.includes('{{')) return false;
  PLACEHOLDER_RE.lastIndex = 0;
  for (const match of body.matchAll(PLACEHOLDER_RE)) {
    if (!isReservedTemplateVariable(match[1])) return true;
  }
  return false;
}

/** Returns whether a template contains any `{{cliora-secret:...}}` reference. */
export function hasSecretReferences(body: string): boolean {
  return /\{\{cliora-secret:[^{}\r\n]+\}\}/i.test(body);
}

/** Builds the initial value map pre-filled with each variable's default value. */
export function initialTemplateValues(variables: readonly PromptTemplateVariable[]): Record<string, string> {
  return Object.fromEntries(variables.map(variable => [variable.name, variable.defaultValue]));
}

/** Same UTF-8 body budget as the prompt library (src-tauri/src/prompts.rs).
 * Calculate expansion before allocating a large, repeated replacement. */
export const TEMPLATE_BODY_BYTES = 1_000_000;
const encoder = new TextEncoder();

export function preparePromptTemplate(template: string) {
  const variables = parsePromptTemplateVariables(template);
  const fixed = template.replace(PLACEHOLDER_RE, (whole, name: string) => isReservedTemplateVariable(name) ? whole : '');
  const fixedBytes = encoder.encode(fixed).length;
  return {
    variables,
    preview(values: Readonly<Record<string, string>>): string | null {
      let bytes = fixedBytes;
      for (const variable of variables) {
        const value = Object.hasOwn(values, variable.name) ? values[variable.name] : variable.defaultValue;
        bytes += encoder.encode(value).length * variable.count;
        if (bytes > TEMPLATE_BODY_BYTES) return null;
      }
      return renderPromptTemplate(template, values, variables);
    },
  };
}

/**
 * Renders a prompt template with user-supplied variable values.
 *
 * - Never mutates `body`.
 * - Preserves `{{cliora-secret:...}}` references verbatim.
 * - Uses a replacer callback so `$&`, `$$`, `$1`, etc. in user values are inserted literally.
 * - Falls back to `defaultValue` when a variable is omitted from `values`.
 */
export function renderPromptTemplate(
  body: string, values: Readonly<Record<string, string>>,
  variables: readonly PromptTemplateVariable[] = parsePromptTemplateVariables(body),
): string {
  if (!body || !body.includes('{{')) return body;
  const fallbackDefaults = new Map<string, string>();
  for (const variable of variables) {
    if (variable.hasDefault) fallbackDefaults.set(variable.name, variable.defaultValue);
  }
  return body.replace(PLACEHOLDER_RE, (whole, name: string, rawDefault: string | undefined) => {
    if (!name || isReservedTemplateVariable(name)) return whole;
    if (Object.prototype.hasOwnProperty.call(values, name)) {
      return values[name] ?? '';
    }
    if (rawDefault !== undefined) return rawDefault;
    return fallbackDefaults.get(name) ?? '';
  });
}
