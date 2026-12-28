import type { ToolUiAdapter } from '../contract';
import { ompIcon } from './icon';
import { OmpConfigurationEditor } from './ConfigurationEditor';

/**
 * oh-my-pi (OMP) presentation root. Capability work adds behaviour inside its
 * own files; registration, icon and the configuration editor entry stay here.
 */
export const ompUiAdapter: ToolUiAdapter = {
  id: 'omp',
  icon: ompIcon,
  configuration: { Editor: OmpConfigurationEditor },
};
