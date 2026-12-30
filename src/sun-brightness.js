import { useCallback, useLayoutEffect, useState } from 'react';

const STORAGE_KEY = 'daylight-sun-brightness';
export const DEFAULT_SUN_BRIGHTNESS = 88;

// Takes a stored string or a slider number. Zero is a real choice; missing or unreadable values use the default.
export function normalizeSunBrightness(value) {
  const number = typeof value === 'string' && value.trim() ? Number(value) : value;
  return typeof number === 'number' && Number.isFinite(number)
    ? Math.min(100, Math.max(0, Math.round(number))) : DEFAULT_SUN_BRIGHTNESS;
}
export function useSunBrightness() {
  const [brightness, update] = useState(() => {
    try { return normalizeSunBrightness(localStorage.getItem(STORAGE_KEY)); }
    catch { return DEFAULT_SUN_BRIGHTNESS; }
  });
  const setBrightness = useCallback(value => {
    const next = normalizeSunBrightness(value);
    update(next);
    try { localStorage.setItem(STORAGE_KEY, String(next)); } catch {}
  }, []);
  const resetBrightness = useCallback(() => setBrightness(DEFAULT_SUN_BRIGHTNESS), [setBrightness]);
  useLayoutEffect(() => {
    document.documentElement.style.setProperty('--sun-brightness', String(brightness / 100));
  }, [brightness]);
  return { brightness, setBrightness, resetBrightness };
}
