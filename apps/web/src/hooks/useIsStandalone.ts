import { INSTALLED_APP_QUERY, isIosHomeScreenApp } from '../lib/display-mode';
import { useMediaQuery } from './useMediaQuery';

/**
 * Returns true when the app is running as an installed PWA (standalone mode).
 * Covers both the standard `display-mode: standalone` media query and the
 * legacy `navigator.standalone` property used by older iOS Safari.
 */
export function useIsStandalone(): boolean {
  const displayStandalone = useMediaQuery(INSTALLED_APP_QUERY);
  return displayStandalone || isIosHomeScreenApp();
}
