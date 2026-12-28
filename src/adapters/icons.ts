import type { ToolIconDeclaration } from './iconContract';
import { claudeIcon } from './claude/icon';
import { codexIcon } from './codex/icon';
import { grokIcon } from './grok/icon';
import { piIcon } from './pi/icon';
import { opencodeIcon } from './opencode/icon';
import { zcodeIcon } from './zcode/icon';
import { qoderCnIcon } from './qoder_cn/icon';
import { kimiCodeIcon } from './kimi_code/icon';
import { deepseekIcon } from './deepseek/icon';
import { codebuddyIcon } from './codebuddy/icon';
import { mimoCodeIcon } from './mimo_code/icon';
import { clineIcon } from './cline/icon';
import { devinIcon } from './devin/icon';
import { commandCodeIcon } from './command_code/icon';
import { antigravityIcon } from './antigravity/icon';
import { kiroIcon } from './kiro/icon';
import { cursorIcon } from './cursor/icon';
import { minimaxCodeIcon } from './minimax_code/icon';
import { ompIcon } from './omp/icon';
import { copilotIcon } from './copilot/icon';
import { gooseIcon } from './goose/icon';

/*
 * Composition root of the CLI icons, shared by the desktop and the mobile app. It imports nothing but the
 * `icon.ts` of each adapter: the mobile bundle must not receive configuration editors or the desktop catalog.
 */
const declarations = new Map<string, ToolIconDeclaration>([
  claudeIcon,
  codexIcon,
  grokIcon,
  piIcon,
  opencodeIcon,
  zcodeIcon,
  qoderCnIcon,
  kimiCodeIcon,
  deepseekIcon,
  codebuddyIcon,
  mimoCodeIcon,
  clineIcon,
  devinIcon,
  commandCodeIcon,
  antigravityIcon,
  kiroIcon,
  cursorIcon,
  minimaxCodeIcon,
  ompIcon,
  copilotIcon,
  gooseIcon,
].map((icon) => [icon.toolId, icon]));

export function toolIconFor(toolId: string): ToolIconDeclaration | undefined {
  return declarations.get(toolId);
}
