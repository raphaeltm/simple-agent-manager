import { type ReactNode, useEffect, useState } from 'react';

/**
 * A lone audio file in the browser's player, or `fallback` once the browser gives up on it
 * (unsupported codec, damaged file). Used by the Library preview and by the viewer for a file a
 * person sent; both read an API URL that answers byte ranges, so the player can seek.
 */
export function AudioViewer({
  src,
  filename,
  fallback,
}: {
  src: string;
  filename: string;
  fallback: ReactNode;
}) {
  const [failed, setFailed] = useState(false);
  // A new file is a new chance to play.
  useEffect(() => setFailed(false), [src]);
  if (failed) return <>{fallback}</>;
  return (
    <div className="flex h-full min-h-[30vh] flex-1 items-center justify-center p-6">
      {/* eslint-disable-next-line jsx-a11y/media-has-caption -- a lone uploaded recording has no
          caption file to attach; there is no track to point at. */}
      <audio
        src={src}
        controls
        preload="metadata"
        aria-label={`Audio ${filename}`}
        data-testid="audio-preview"
        className="w-full max-w-[520px]"
        onError={() => setFailed(true)}
      />
    </div>
  );
}
