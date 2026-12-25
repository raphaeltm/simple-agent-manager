/** One POSIX shell word that expands to exactly `value`. */
export function shellQuote(value: string): string {
  const escapedSingleQuote = String.raw`'\''`;
  return `'${value.replaceAll("'", escapedSingleQuote)}'`;
}
