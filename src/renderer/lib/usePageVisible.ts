import { useEffect, useState } from 'react';

function readPageVisible(): boolean {
  if (typeof document === 'undefined') return true;
  return !document.hidden;
}

/**
 * Tracks whether the renderer window is currently visible (`!document.hidden`).
 * Used to pause all background polling intervals while PrismX is hidden in the
 * system tray or minimized, dropping idle background CPU usage to ~0%.
 */
export function usePageVisible(): boolean {
  const [visible, setVisible] = useState<boolean>(readPageVisible);

  useEffect(() => {
    if (typeof document === 'undefined') return;
    const sync = () => setVisible(!document.hidden);
    document.addEventListener('visibilitychange', sync);
    return () => {
      document.removeEventListener('visibilitychange', sync);
    };
  }, []);

  return visible;
}
