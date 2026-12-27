import { describe, expect, it } from 'vitest';

import {
  isVmSessionCookieName,
  scopeWorkspaceSessionCookies,
} from '../../../src/lib/workspace-session-cookies';

// Edge cases of the cookie rewrite. The Worker-runtime suite
// (tests/workers/workspace-session-cookie-scope.test.ts) covers the proxy path itself.
const BASE = 'example.test';

function scope(setCookies: string[], requestCookie = '', baseDomain = BASE): string[] {
  const headers = new Headers();
  for (const cookie of setCookies) headers.append('set-cookie', cookie);
  const response = new Response('ok', { status: 200, headers });
  const requestHeaders = new Headers(requestCookie ? { cookie: requestCookie } : {});
  return scopeWorkspaceSessionCookies(response, requestHeaders, baseDomain).headers.getSetCookie();
}

const clearsFor = (setCookies: string[]) =>
  setCookies.filter((c) => /max-age=0/i.test(c)).map((c) => c.slice(0, c.indexOf('=')));

describe('isVmSessionCookieName', () => {
  it.each([
    ['vm_session', true],
    ['vm_session_01KSC0000000000000000000000', true],
    ['__Secure-vm_session', true],
    ['__Host-vm_session_abc', true],
    [' vm_session ', true],
    ['vm_sessionx', false],
    ['my_vm_session', false],
    ['VM_SESSION', false],
    ['theme', false],
    ['', false],
  ])('%j -> %s', (name, expected) => {
    expect(isVmSessionCookieName(name)).toBe(expected);
  });
});

describe('scopeWorkspaceSessionCookies edge cases', () => {
  it('removes every Domain attribute, whatever its case, and keeps one SameSite=Strict', () => {
    const [rewritten] = scope([
      'vm_session=v; domain=.example.test; Path=/; DOMAIN=example.test; SameSite=None; samesite=lax',
    ]);
    expect(rewritten).toBe('vm_session=v; Path=/; SameSite=Strict');
  });

  it('adds SameSite=Strict to a cookie with no attributes', () => {
    expect(scope(['vm_session=v'])[0]).toBe('vm_session=v; SameSite=Strict');
  });

  it('clears a __Secure- prefixed name but never a __Host- one, which cannot carry a Domain', () => {
    const result = scope([], '__Secure-vm_session=a; __Host-vm_session=b');
    expect(clearsFor(result)).toEqual(['__Secure-vm_session']);
  });

  it('appends no clear when BASE_DOMAIN is empty, but still makes the cookie host-only', () => {
    const result = scope(['vm_session=v; Domain=.example.test'], 'vm_session=old', '');
    expect(result).toEqual(['vm_session=v; SameSite=Strict']);
  });

  it('leaves look-alike names and their cookies alone', () => {
    const cookies = [
      'vm_sessionx=1; Domain=.example.test',
      'my_vm_session=2; Domain=.example.test',
    ];
    expect(scope(cookies, 'vm_sessionx=1; my_vm_session=2')).toEqual(cookies);
  });

  it('clears each session name once even when the agent set it and the browser sent it', () => {
    const result = scope(['vm_session=new; Domain=.example.test'], 'vm_session=old');
    expect(clearsFor(result)).toEqual(['vm_session']);
    expect(result[1]).toBe(
      'vm_session=; Domain=example.test; Path=/; Expires=Thu, 01 Jan 1970 00:00:00 GMT; Max-Age=0; Secure; HttpOnly; SameSite=Lax'
    );
  });
});
