import { useState } from 'react';
import { toolIconFor } from '@cliora/adapters/icons';
import { IconTerminal } from './Icons';
import { useMobileTheme } from './MobileThemeProvider';
import styles from './ToolIcon.module.css';

/** The mark of a CLI, from the declarations of the desktop adapters. Custom agents get the terminal glyph. */
export function ToolIcon({ toolId, size = 28 }: { toolId: string; size?: number }) {
  const { resolvedTheme } = useMobileTheme();
  const [failed, setFailed] = useState<string | null>(null);
  const icon = toolIconFor(toolId);
  const source = resolvedTheme === 'dark' && icon?.dark ? icon.dark : icon?.light;
  const shown = icon && source && source !== failed;
  return (
    <span
      className={`${styles.icon} ${shown && icon.tile === 'light' ? styles.lightTile : ''}`}
      style={{ width: size, height: size }}
      aria-hidden="true"
      data-tool-icon={shown ? icon.toolId : ''}
    >
      {shown ? (
        <img
          src={source}
          alt=""
          style={{ objectFit: icon.fit ?? 'contain', transform: `scale(${icon.scale ?? 1})` }}
          onError={() => setFailed(source)}
        />
      ) : (
        <IconTerminal size={Math.round(size * 0.57)} />
      )}
    </span>
  );
}
