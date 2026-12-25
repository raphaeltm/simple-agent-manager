import { useEffect, useState } from 'react';

/**
 * A `blob:` URL for a local file, revoked when the file changes or the consumer unmounts.
 * Each consumer owns its own URL, so a thumbnail unmounting never breaks an open viewer.
 */
export function useObjectUrl(file: File | null): string | null {
  const [state, setState] = useState<{ file: File; url: string } | null>(null);
  useEffect(() => {
    if (!file) return;
    const url = URL.createObjectURL(file);
    setState({ file, url });
    return () => URL.revokeObjectURL(url);
  }, [file]);
  return state && state.file === file ? state.url : null;
}
