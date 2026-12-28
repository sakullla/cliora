import { quoteAttachmentPath } from '../attachments';
import type { ToolUiAdapter } from '../contract';
import { grokIcon } from './icon';
export const grokUiAdapter: ToolUiAdapter = {
  // Grok accepts dropped image paths; keep each paste independently parseable.
  attachmentPastes: (paths) => paths.map(quoteAttachmentPath),
  remoteAgent: { root: '.grok/agents', extension: 'md' }, id: 'grok',
  officialUsage: { accountRequired: false, automaticRefresh: false }, icon: grokIcon };
