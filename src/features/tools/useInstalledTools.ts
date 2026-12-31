import { useCallback, useEffect, useRef, useState } from 'react';
import { native, nativeAvailable } from '../../lib/native';
import type { InstalledToolScanItem } from '../../types/native';

/** Keep the last usable scan during a retry. Never interpret an unavailable scan as zero installs. */
export function useInstalledTools() {
  const [items, setItems] = useState<InstalledToolScanItem[]>([]);
  const [scanning, setScanning] = useState(nativeAvailable);
  const [failed, setFailed] = useState(false);
  const sequence = useRef(0);
  const rescan = useCallback(async () => {
    if (!nativeAvailable) return;
    const current = ++sequence.current;
    setScanning(true);
    setFailed(false);
    try {
      const result = await native.scanInstalledToolsFast(true);
      if (sequence.current !== current) return;
      if (Array.isArray(result)) setItems(result);
      else setFailed(true);
    } catch {
      if (sequence.current === current) setFailed(true);
    } finally {
      if (sequence.current === current) setScanning(false);
    }
  }, []);
  useEffect(() => {
    void rescan();
    return () => { sequence.current++; };
  }, [rescan]);
  return { items, scanning, failed, rescan };
}
