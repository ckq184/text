import { useCallback, useSyncExternalStore } from 'react';

type DisplayMode = 'chat' | 'compact';

const DEFAULT_MODE: DisplayMode = 'chat';
const STORAGE_KEY = 'ckqclaw-display-mode';
const listeners = new Set<() => void>();

function readMode(): DisplayMode {
  if (typeof window === 'undefined') return DEFAULT_MODE;
  const stored = window.localStorage.getItem(STORAGE_KEY);
  return stored === 'compact' ? 'compact' : DEFAULT_MODE;
}

function subscribe(cb: () => void) {
  listeners.add(cb);
  return () => listeners.delete(cb);
}

export function useDisplayMode() {
  const getSnapshot = useCallback(() => readMode(), []);
  const setMode = useCallback((mode: DisplayMode) => {
    if (typeof window !== 'undefined') {
      window.localStorage.setItem(STORAGE_KEY, mode);
    }
    listeners.forEach((cb) => cb());
  }, []);
  const mode = useSyncExternalStore(subscribe, getSnapshot, () => DEFAULT_MODE);
  const toggle = useCallback(() => {
    setMode(mode === 'chat' ? 'compact' : 'chat');
  }, [mode, setMode]);
  return { mode, toggle, setMode };
}
