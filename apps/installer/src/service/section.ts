// One dashboard section as owner-page.ts serves it: its HTML and the hints the page's script
// reads from the wrapper (client-script.ts).
import { escape } from './html';

export interface Section {
  html: string;
  /** Seconds until the visible section refreshes itself; 0 or absent: it does not. */
  refresh?: number;
  /** Marks the section's tab: something here needs the owner. */
  attention?: boolean;
  /** The header's status chip (the overview only). */
  status?: { label: string; tone: 'ok' | 'busy' | 'warn' | 'neutral' };
}

export function sectionWrapper(section: Section): string {
  return (
    '<div class="svc-section" data-refresh="' +
    String(Math.max(0, Math.round(section.refresh ?? 0))) +
    '"' +
    (section.attention ? ' data-attention="1"' : '') +
    (section.status
      ? ' data-status="' +
        escape(section.status.label) +
        '" data-tone="' +
        escape(section.status.tone) +
        '"'
      : '') +
    '>' +
    section.html +
    '</div>'
  );
}

/** A solid status chip. */
export function chip(label: string, tone: 'ok' | 'busy' | 'warn' | 'neutral'): string {
  return '<span class="svc-chip svc-chip--' + tone + '">' + escape(label) + '</span>';
}
