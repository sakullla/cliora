import { quoteAttachmentPath } from '../attachments';
import type { ToolUiAdapter } from '../contract';
import { opencodeIcon } from './icon';
import { OpenCodeConfigurationEditor } from './ConfigurationEditor';
import i18n from '../../i18n';
export const opencodeUiAdapter: ToolUiAdapter = {
  // OpenCode pasteInputText recognizes a pasted image file path.
  attachmentPastes: (paths) => paths.map(quoteAttachmentPath),
  remoteAgent: { root: '.config/opencode/agents', extension: 'md' }, id: 'open_code',
  accounts: {
    get description() { return i18n.t('tools.adapters.opencode.accounts.description'); },
    get nativeDescription() { return i18n.t('tools.adapters.opencode.accounts.nativeDescription'); },
    get managedDescription() { return i18n.t('tools.adapters.opencode.accounts.managedDescription'); },
    get defaultLabel() { return i18n.t('tools.adapters.opencode.accounts.defaultLabel'); },
    methods: { get browser() { return i18n.t('tools.adapters.opencode.accounts.methodBrowser'); } },
  },
  configuration: { Editor: OpenCodeConfigurationEditor },
  plugins: { get installLabel() { return i18n.t('tools.adapters.opencode.installLabel'); } }, icon: opencodeIcon };
