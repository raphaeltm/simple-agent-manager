/** Render contiguous runs using the fuzzy matcher's UTF-16 indices. */
export function HighlightedText({
  text,
  matches,
  highlightClass = 'text-accent',
}: Readonly<{
  text: string;
  matches: readonly number[];
  highlightClass?: string;
}>) {
  if (matches.length === 0) return <>{text}</>;
  const matched = new Set(matches);
  const parts = [];
  for (let start = 0; start < text.length;) {
    const highlighted = matched.has(start);
    let end = start + 1;
    while (end < text.length && matched.has(end) === highlighted) end++;
    parts.push(
      <span key={start} className={highlighted ? `${highlightClass} font-semibold` : undefined}>
        {text.slice(start, end)}
      </span>
    );
    start = end;
  }
  return <>{parts}</>;
}
