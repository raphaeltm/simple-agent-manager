import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  holdRequests,
  releaseRequests,
  RequestHeldError,
  requestsHeld,
  untilRequestsReleased,
} from '../../../src/lib/request-gate';

const API = 'https://api.example.com';
const PICTURE = 'https://pictures.example.com/one.png';

describe('request barrier', () => {
  const realFetch = window.fetch;
  const network = vi.fn(() => Promise.resolve(new Response('ok')));

  beforeEach(() => {
    network.mockClear();
    window.fetch = network;
    holdRequests();
  });

  afterEach(() => {
    releaseRequests();
    window.fetch = realFetch;
  });

  it('keeps a read back and sends it once when released', async () => {
    const read = fetch(`${API}/api/projects`);
    await Promise.resolve();
    expect(network).not.toHaveBeenCalled();

    releaseRequests();
    await expect(read.then((response) => response.text())).resolves.toBe('ok');
    expect(network).toHaveBeenCalledTimes(1);
  });

  it.each(['POST', 'PUT', 'PATCH', 'DELETE'])('refuses a %s for good', async (method) => {
    await expect(fetch(`${API}/api/projects`, { method })).rejects.toBeInstanceOf(RequestHeldError);
    await expect(fetch(new Request(`${API}/api/projects`, { method }))).rejects.toBeInstanceOf(
      RequestHeldError
    );
    releaseRequests();
    await Promise.resolve();
    expect(network).not.toHaveBeenCalled();
  });

  it('lets only the session check and sign-out through', async () => {
    await fetch(`${API}/api/auth/get-session?fresh=1`);
    await fetch(`${API}/api/auth/sign-out`, { method: 'POST' });
    expect(network).toHaveBeenCalledTimes(2);

    void fetch(`${API}/api/auth/get-session/other`);
    void fetch(`${API}/api/projects?next=/api/auth/get-session`);
    await Promise.resolve();
    expect(network).toHaveBeenCalledTimes(2);
  });

  it('drops a waiting read whose caller gave up', async () => {
    const caller = new AbortController();
    const read = fetch(`${API}/api/projects`, { signal: caller.signal });
    caller.abort();
    await expect(read).rejects.toMatchObject({ name: 'AbortError' });
    releaseRequests();
    await Promise.resolve();
    expect(network).not.toHaveBeenCalled();
  });

  it('refuses sockets, XMLHttpRequest and beacons, and restores them', () => {
    expect(() => new WebSocket('wss://api.example.com/ws')).toThrow(RequestHeldError);
    expect(WebSocket.OPEN).toBe(1);
    expect(() => new XMLHttpRequest().send()).toThrow(RequestHeldError);
    expect(navigator.sendBeacon(`${API}/api/analytics`)).toBe(false);
    const heldSend = XMLHttpRequest.prototype.send;

    releaseRequests();
    expect(window.fetch).toBe(network);
    expect(XMLHttpRequest.prototype.send).not.toBe(heldSend);
    expect(Object.hasOwn(navigator, 'sendBeacon')).toBe(false);
  });

  it('gives a picture its address when released, however it was set', () => {
    const [byAttribute, byProperty, removed, local] = [1, 2, 3, 4].map(() =>
      document.createElement('img')
    ) as [HTMLImageElement, HTMLImageElement, HTMLImageElement, HTMLImageElement];
    byAttribute.setAttribute('src', PICTURE);
    byProperty.src = `${window.location.origin}/api/projects/p/library/f`;
    removed.src = PICTURE;
    removed.removeAttribute('src');
    local.src = '/sam-head.png';
    expect([byAttribute, byProperty, removed].map((image) => image.getAttribute('src'))).toEqual([
      null,
      null,
      null,
    ]);
    expect(local.getAttribute('src')).toBe('/sam-head.png');

    releaseRequests();
    expect(byAttribute.src).toBe(PICTURE);
    expect(byProperty.src).toBe(`${window.location.origin}/api/projects/p/library/f`);
    expect(removed.getAttribute('src')).toBeNull();
    expect(Object.hasOwn(HTMLImageElement.prototype, 'setAttribute')).toBe(false);
  });

  it('tells waiting code when it opens', async () => {
    expect(requestsHeld()).toBe(true);
    const opened = vi.fn();
    void untilRequestsReleased().then(opened);
    await Promise.resolve();
    expect(opened).not.toHaveBeenCalled();
    releaseRequests();
    expect(requestsHeld()).toBe(false);
    await untilRequestsReleased();
    await Promise.resolve();
    expect(opened).toHaveBeenCalledTimes(1);
  });
});
