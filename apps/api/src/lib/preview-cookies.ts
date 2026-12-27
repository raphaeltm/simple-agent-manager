import { isVmSessionCookieName } from './workspace-session-cookies';

/** Preview apps must never receive control-plane or VM-agent session cookies. */
export function stripPreviewAuthCookies(headers: Headers): void {
  const cookie = headers.get('cookie');
  if (!cookie) return;
  const retained = cookie
    .split(';')
    .filter((part) => {
      const rawName = part.slice(0, part.indexOf('=')).trim();
      const name = rawName.replace(/^__(?:Secure|Host)-/, '');
      return (
        name !== 'sam_port_access' &&
        !isVmSessionCookieName(rawName) &&
        !name.startsWith('better-auth.')
      );
    })
    .map((part) => part.trim())
    .filter(Boolean);
  if (retained.length) headers.set('cookie', retained.join('; '));
  else headers.delete('cookie');
}
