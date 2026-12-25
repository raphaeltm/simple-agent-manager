import { afterEach, describe, expect, it, vi } from 'vitest';

import { getLibraryFile, getLibraryFilePreviewUrl } from '../../../src/lib/api/library';

afterEach(() => {
  vi.unstubAllGlobals();
});

/**
 * A file id reaches these from an inbox link an agent wrote. It must stay one path segment:
 * unencoded, `x/../tags` would be read as another route.
 */
describe('library file paths', () => {
  it('keeps a file id inside its own path segment in the preview URL', () => {
    expect(getLibraryFilePreviewUrl('p1', 'a/../b?x#y')).toContain(
      '/api/projects/p1/library/a%2F..%2Fb%3Fx%23y/preview'
    );
    // An ordinary id is unchanged.
    expect(getLibraryFilePreviewUrl('p1', '01MAK5JBV8QGGZPADQ4A214RDA')).toContain(
      '/api/projects/p1/library/01MAK5JBV8QGGZPADQ4A214RDA/preview'
    );
  });

  it('keeps a file id inside its own path segment when reading the file', async () => {
    const seen: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        seen.push(typeof input === 'string' ? input : input.toString());
        return new Response(JSON.stringify({ file: { id: 'x' }, tags: [] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      })
    );
    await getLibraryFile('p1', 'a/../b?x');
    expect(seen).toHaveLength(1);
    expect(seen[0]).toContain('/api/projects/p1/library/a%2F..%2Fb%3Fx');
  });
});
