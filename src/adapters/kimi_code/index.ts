import { quoteAttachmentPath } from '../attachments';
import type { ToolUiAdapter } from '../contract';
import { kimiCodeIcon } from './icon';
import { KimiConfigurationEditor } from './ConfigurationEditor';

export const kimiCodeUiAdapter: ToolUiAdapter = {
  // Kimi native file mentions use @path or @"path with spaces".
  attachmentPastes: (paths) => [paths.map((path) => `@${quoteAttachmentPath(path)}`).join(' ')],
  remoteAgent: { root: '.kimi-code/agents', extension: 'md' },
  icon: kimiCodeIcon,
  id: 'kimi_code',
  configuration: { Editor: KimiConfigurationEditor },
};
