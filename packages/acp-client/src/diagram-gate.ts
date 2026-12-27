/**
 * Lets the host page hold back diagrams. Mermaid builds a diagram in the live page before its
 * output can be sanitized, and styles in the source can name web addresses the browser then loads.
 * Kept apart from `./mermaid` so a page's first script can import it at almost no cost.
 */
let allowed: Promise<void> | undefined;

/** Render no diagram until `until` resolves. */
export function holdDiagrams(until: Promise<void>): void {
  allowed = until;
}

export function diagramsAllowed(): Promise<void> | undefined {
  return allowed;
}
