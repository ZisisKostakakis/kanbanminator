import { useEffect, useRef, useCallback } from 'react';
import { resetDemo } from '../api';

const INACTIVITY_MS = 5 * 60 * 1000; // 5 minutes

export function useDemoInactivityReset(enabled: boolean, onReset: () => void) {
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const scheduleReset = useCallback(() => {
    if (timerRef.current) clearTimeout(timerRef.current);
    timerRef.current = setTimeout(async () => {
      try {
        await resetDemo();
      } catch {
        // Backend will broadcast tasks_reset; even on error we call onReset
        onReset();
      }
    }, INACTIVITY_MS);
  }, [onReset]);

  useEffect(() => {
    if (!enabled) return;

    const events = ['click', 'pointerdown', 'keydown', 'touchstart'] as const;
    const handler = () => scheduleReset();

    events.forEach((e) => window.addEventListener(e, handler, { passive: true }));
    scheduleReset(); // start the initial timer

    return () => {
      events.forEach((e) => window.removeEventListener(e, handler));
      if (timerRef.current) clearTimeout(timerRef.current);
    };
  }, [enabled, scheduleReset]);
}
