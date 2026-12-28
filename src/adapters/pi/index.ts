import { quoteAttachmentPath } from '../attachments';
import type { ToolUiAdapter } from '../contract';
import { piIcon } from './icon';
import { PiConfigurationEditor } from './ConfigurationEditor';
import i18n from '../../i18n';
export const piUiAdapter: ToolUiAdapter = {
  // Pi clipboard handling materializes an image and inserts its file path.
  attachmentPastes: (paths) => [paths.map(quoteAttachmentPath).join(' ')],
  id: 'pi',
  accounts: {
    get description() { return i18n.t('tools.adapters.pi.accounts.description'); },
    get nativeDescription() { return i18n.t('tools.adapters.pi.accounts.nativeDescription'); },
    get managedDescription() { return i18n.t('tools.adapters.pi.accounts.managedDescription'); },
    get defaultLabel() { return i18n.t('tools.adapters.pi.accounts.defaultLabel'); },
    methods: { get browser() { return i18n.t('tools.adapters.pi.accounts.methodBrowser'); } },
  },
  configuration: { Editor: PiConfigurationEditor },
  plugins: { projectTrust: true, projectUpdate: false }, primaryRole: 'models', icon: piIcon };
