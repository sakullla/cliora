import { useEffect, useState } from 'react';

/** Someone is selecting text: new content must not move it away under the finger. */
export function useTextSelected(): boolean {
  const [selected, setSelected] = useState(false);
  useEffect(() => {
    const read = () => {
      const selection = window.getSelection();
      setSelected(Boolean(selection && !selection.isCollapsed && selection.toString().trim()));
    };
    document.addEventListener('selectionchange', read);
    return () => document.removeEventListener('selectionchange', read);
  }, []);
  return selected;
}
