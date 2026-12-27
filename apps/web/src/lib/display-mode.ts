/** Matches a page running as an installed app (`"display": "standalone"` in the manifest). */
export const INSTALLED_APP_QUERY = '(display-mode: standalone)';

/** The older iOS home-screen flag, which predates the media query. */
export function isIosHomeScreenApp(): boolean {
  return (
    typeof navigator !== 'undefined' && (navigator as { standalone?: boolean }).standalone === true
  );
}

/** Whether this page runs as the installed app rather than in a browser tab. */
export function isInstalledApp(): boolean {
  if (isIosHomeScreenApp()) return true;
  return (
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia(INSTALLED_APP_QUERY).matches
  );
}
