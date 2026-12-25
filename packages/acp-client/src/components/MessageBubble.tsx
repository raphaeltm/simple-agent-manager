import { Highlight, themes } from 'prism-react-renderer';
import React, { useMemo } from 'react';
import type { Components } from 'react-markdown';
import Markdown from 'react-markdown';

import { REMARK_PLUGINS } from './markdown-config';
import { MermaidCodeFallback, MermaidDiagram } from './MermaidDiagram';
import { MessageActions } from './MessageActions';
import { TypewriterText } from './TypewriterText';
import { UserMessageFade } from './UserMessageFade';

const NIGHT_OWL_CODE_BACKGROUND = '#011627';
const NIGHT_OWL_CODE_FOREGROUND = '#d6deeb';

interface MessageBubbleProps {
  text: string;
  role: 'user' | 'agent';
  streaming?: boolean;
  /** When true, text fades in per character: agent text via TypewriterText, user text via UserMessageFade. */
  animated?: boolean;
  /** Unix-millisecond timestamp for metadata display. */
  timestamp?: number;
  /** TTS API base URL for server-side text-to-speech (e.g., "https://api.example.com/api/tts"). */
  ttsApiUrl?: string;
  /** Unique storage ID for caching TTS audio (e.g., message ID). */
  ttsStorageId?: string;
  /** Optional callback to delegate audio playback to a global player. */
  onPlayAudio?: () => void;
  /** Optional callback when a file path link is clicked. Receives path and optional line number. */
  onFileClick?: (path: string, line?: number | null) => void;
  /**
   * Optional CSS class for the bubble container — allows theming from the app layer.
   * It replaces the built-in colors, including the solid blue user bubble, so the
   * action buttons switch from their light-on-dark palette to the theme's colors.
   */
  bubbleClassName?: string;
  /**
   * `bubble` (default) draws the message as a card capped at 80% of the row. `flush` lays it
   * on the surface at the full row width with no padding, rounding or built-in colors, for
   * agent replies that should read like a document rather than a chat bubble.
   */
  layout?: 'bubble' | 'flush';
  /**
   * `link` draws a markdown image as a link the reader may follow and never requests it, for
   * a surface that must not contact another site just by being read (an inbox item). `inline`
   * (default) draws the picture, as a chat does.
   */
  images?: 'inline' | 'link';
}

/**
 * Detect whether a markdown link href looks like a file path rather than a URL.
 * File paths are routed to the file browser instead of opening a new window.
 */
export function isFilePathHref(href: string | undefined): href is string {
  if (!href) return false;
  // URLs, anchors, and special protocols are not file paths
  if (/^(https?:|ftp:|wss?:|file:|mailto:|#|javascript:|tel:|data:|blob:)/i.test(href))
    return false;
  // Bare hostnames without protocol (e.g., www.example.com, docs.example.com) are URLs, not file paths
  if (/^(www\.|([a-z0-9-]+\.)+?(com|org|net|io|dev|app|co|edu|gov)\b)/i.test(href)) return false;
  // Must contain a dot (extension) or a slash (path separator) to look like a file path
  // Examples: src/main.ts, ./foo/bar.js, package.json, README.md
  return /[./]/.test(href);
}

/**
 * Parse a file path reference that may include a line number suffix.
 * Examples: "src/main.ts:42" → { path: "src/main.ts", line: 42 }
 *           "src/main.ts" → { path: "src/main.ts", line: null }
 */
export function parseFilePathRef(ref: string): { path: string; line: number | null } {
  const match = ref.match(/^(.+?):(\d+)$/);
  if (match) {
    const [, path, lineStr] = match;
    if (path === undefined || lineStr === undefined) {
      throw new Error(
        `parseFilePathRef: regex match unexpectedly missing capture groups for "${ref}"`
      );
    }
    return { path, line: parseInt(lineStr, 10) };
  }
  return { path: ref, line: null };
}

/** Syntax-highlighted fenced code block using prism-react-renderer. */
function HighlightedCode({ code, language }: { code: string; language: string }) {
  return (
    <Highlight theme={themes.nightOwl} code={code} language={language || 'text'}>
      {({ tokens, getLineProps, getTokenProps }) => (
        <pre
          className="p-3 rounded-md overflow-x-auto text-xs whitespace-pre"
          style={{
            margin: 0,
            background: NIGHT_OWL_CODE_BACKGROUND,
            color: NIGHT_OWL_CODE_FOREGROUND,
            fontFamily: 'monospace',
            lineHeight: '1.5',
          }}
        >
          {tokens.map((line, lineIdx) => {
            const lineProps = getLineProps({ line });
            return (
              <div
                key={lineIdx}
                {...lineProps}
                style={{
                  ...lineProps.style,
                  display: 'flex',
                  padding: 0,
                  whiteSpace: 'pre',
                  minHeight: '1.5em',
                }}
              >
                <span
                  aria-hidden="true"
                  style={{
                    display: 'inline-block',
                    width: '2em',
                    textAlign: 'right',
                    paddingRight: '0.75em',
                    opacity: 0.4,
                    userSelect: 'none',
                    flexShrink: 0,
                    color: '#637777',
                  }}
                >
                  {lineIdx + 1}
                </span>
                <span style={{ flex: 1 }}>
                  {line.map((token, tokenIdx) => {
                    const tokenProps = getTokenProps({ token });
                    return <span key={tokenIdx} {...tokenProps} />;
                  })}
                </span>
              </div>
            );
          })}
        </pre>
      )}
    </Highlight>
  );
}

/** Shared pre component that unwraps the wrapper element. */
const SharedPre: Components['pre'] = ({ children }) => <>{children}</>;

/** Shared link component for external URLs. */
const SharedLink: Components['a'] = ({ href, children }) => (
  <a href={href} target="_blank" rel="noopener noreferrer" className="text-blue-400 underline">
    {children}
  </a>
);

/** A markdown image as a link: its words are the caption, or the address when it has none. */
const ImageAsLink: NonNullable<Components['img']> = ({ src, alt, title }) => {
  const address = typeof src === 'string' ? src : '';
  const words = alt?.trim() || title?.trim() || address;
  if (!address) return <span>{words}</span>;
  return (
    <a href={address} target="_blank" rel="noopener noreferrer" className="text-blue-400 underline">
      {words}
    </a>
  );
};

const DEFAULT_CODE_OPTIONS: Readonly<{ renderMermaid: boolean }> = { renderMermaid: true };

/** Build a code component with a configurable inline-code class. */
function makeCodeComponent(
  inlineClassName: string,
  options: Readonly<{ renderMermaid: boolean }> = DEFAULT_CODE_OPTIONS
): NonNullable<Components['code']> {
  const CodeComponent: NonNullable<Components['code']> = ({ className, children, ...props }) => {
    const match = /language-([^\s]+)/.exec(className || '');
    const code = String(children ?? '').replace(/\n$/, '');
    // A fenced block with no language has no `language-*` class, so the old
    // `!match && !className` test misclassified it as inline and collapsed its
    // newlines. Inline code never contains a newline, so a multi-line block is
    // reliably a block regardless of language.
    const isBlock = !!match || code.includes('\n');
    if (!isBlock) {
      return (
        <code
          className={`${inlineClassName} px-1 py-0.5 rounded text-xs font-mono break-all`}
          {...props}
        >
          {children}
        </code>
      );
    }
    if (match) {
      const language = (match[1] ?? '').toLowerCase();
      if (language === 'mermaid') {
        return (
          <div className="my-2">
            {options.renderMermaid ? (
              <MermaidDiagram code={code} />
            ) : (
              <MermaidCodeFallback code={code} />
            )}
          </div>
        );
      }
      return (
        <div className="my-2">
          <HighlightedCode code={code} language={language} />
        </div>
      );
    }
    // Language-less block (e.g. command output): preserve line breaks with a
    // plain dark <pre>; no syntax highlighting or line numbers. Wrapped in a
    // my-2 div to match the typed-code path's vertical spacing (the <pre>'s own
    // margin is zeroed by the inline style).
    return (
      <div className="my-2">
        <pre
          className="p-3 rounded-md overflow-x-auto text-xs whitespace-pre"
          style={{
            margin: 0,
            background: NIGHT_OWL_CODE_BACKGROUND,
            color: NIGHT_OWL_CODE_FOREGROUND,
            fontFamily: 'monospace',
            lineHeight: '1.5',
          }}
        >
          {code}
        </pre>
      </div>
    );
  };
  return CodeComponent;
}

// Stable Markdown component overrides — hoisted to module scope so
// react-markdown sees the same component references across renders.
// This prevents unmount/remount of custom renderers which was destroying
// DOM nodes (resetting horizontal scroll position on code blocks).
/**
 * Lists need an explicit marker and indent: Tailwind's preflight sets `list-style: none` and
 * zeroes the padding on every ul/ol, so without these a bulleted answer renders as unindented
 * run-on lines (idea 01M0JQBW9E0T5PJZXY0K72V9BX).
 */
const SharedList: Components = {
  ul: ({ children }) => <ul className="my-2 list-disc pl-[22px]">{children}</ul>,
  ol: ({ children }) => <ol className="my-2 list-decimal pl-[22px]">{children}</ol>,
  li: ({ children }) => <li className="mb-1">{children}</li>,
};

const USER_MARKDOWN_COMPONENTS: Components = {
  pre: SharedPre,
  code: makeCodeComponent('bg-blue-500 text-blue-50'),
  a: SharedLink,
  ...SharedList,
};

/** Default agent markdown components (no file click handler — links open in new tab). */
const AGENT_MARKDOWN_COMPONENTS: Components = {
  pre: SharedPre,
  code: makeCodeComponent('bg-gray-100 text-gray-800'),
  a: SharedLink,
  ...SharedList,
};

/**
 * Build agent markdown components with file-path link interception.
 * When onFileClick is provided, links that look like file paths call the handler
 * instead of opening a new browser window.
 */
function buildAgentMarkdownComponents(
  onFileClick: (path: string, line?: number | null) => void,
  options: Readonly<{ renderMermaid: boolean }> = DEFAULT_CODE_OPTIONS
): Components {
  return {
    pre: SharedPre,
    code: makeCodeComponent('bg-gray-100 text-gray-800', options),
    ...SharedList,
    a: ({ href, children }) => {
      if (isFilePathHref(href)) {
        const { path, line } = parseFilePathRef(href);
        return (
          <button
            type="button"
            aria-label={`Open ${path} in file browser`}
            className="text-blue-600 hover:text-blue-800 underline decoration-dotted font-mono text-inherit bg-transparent border-none cursor-pointer px-0.5 py-0.5 inline-flex items-center focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-500 rounded-sm"
            onClick={(e) => {
              e.preventDefault();
              onFileClick(path, line);
            }}
          >
            {children}
          </button>
        );
      }
      return (
        <a
          href={href}
          target="_blank"
          rel="noopener noreferrer"
          className="text-blue-400 underline"
        >
          {children}
        </a>
      );
    },
  };
}

/**
 * Renders a single message bubble with markdown support and syntax highlighting.
 * Agent messages are left-aligned, user messages are right-aligned.
 *
 * Wrapped in React.memo to prevent re-renders when parent state changes
 * (e.g., scroll position, input value) don't affect this component's props.
 */
export const MessageBubble = React.memo(function MessageBubble({
  text,
  role,
  streaming,
  animated,
  timestamp,
  ttsApiUrl,
  ttsStorageId,
  onPlayAudio,
  onFileClick,
  bubbleClassName,
  layout = 'bubble',
  images = 'inline',
}: MessageBubbleProps) {
  const isUser = role === 'user';
  const flush = layout === 'flush';
  const renderMermaid = !streaming && !animated;
  // When onFileClick is provided for agent messages, build components that intercept file-path links.
  // useMemo ensures stable references — react-markdown won't unmount/remount custom renderers.
  const agentComponents = useMemo(() => {
    if (onFileClick) {
      return buildAgentMarkdownComponents(onFileClick, { renderMermaid });
    }
    if (!renderMermaid) {
      return {
        ...AGENT_MARKDOWN_COMPONENTS,
        code: makeCodeComponent('bg-gray-100 text-gray-800', { renderMermaid }),
      };
    }
    return AGENT_MARKDOWN_COMPONENTS;
  }, [onFileClick, renderMermaid]);
  const userComponents = useMemo(
    () =>
      renderMermaid
        ? USER_MARKDOWN_COMPONENTS
        : {
            ...USER_MARKDOWN_COMPONENTS,
            code: makeCodeComponent('bg-blue-500 text-blue-50', { renderMermaid }),
          },
    [renderMermaid]
  );
  const drawn = isUser ? userComponents : agentComponents;
  // Memoized: a new components object remounts every custom renderer under it.
  const components = useMemo(
    () => (images === 'link' ? { ...drawn, img: ImageAsLink } : drawn),
    [drawn, images]
  );
  // Agent text is still arriving while streaming or animating, so its actions
  // wait for it to settle. A user message is complete once sent (its fade-in is
  // cosmetic), so its actions show at once and stay mounted when the fade ends.
  const textSettled = isUser || (!streaming && !animated);
  const showActions = textSettled && timestamp != null && timestamp > 0;

  return (
    <div className={`flex ${isUser ? 'justify-end' : 'justify-start'} mb-4`}>
      <div
        className={`min-w-0 ${flush ? 'w-full' : 'max-w-[80%] rounded-lg px-4 py-3'} ${
          bubbleClassName
            ? bubbleClassName
            : flush
              ? ''
              : isUser
                ? 'bg-blue-600 text-white'
                : 'bg-white border border-gray-200 text-gray-900'
        }`}
      >
        <div className="prose prose-sm max-w-none overflow-x-auto break-words">
          {animated && isUser ? (
            <UserMessageFade text={text} />
          ) : isUser ? (
            <Markdown remarkPlugins={REMARK_PLUGINS} components={components}>
              {text}
            </Markdown>
          ) : (
            // Mounted whether or not it is animating: it remembers what is already on screen, so
            // a chunk that arrives for a settled reply types only the new text.
            <TypewriterText
              text={text}
              animated={animated ?? false}
              markdownComponents={components}
            />
          )}
        </div>
        {streaming && !animated && (
          <span className="inline-block mt-1 text-xs opacity-60 animate-pulse">...</span>
        )}
        {showActions && (
          <MessageActions
            text={text}
            timestamp={timestamp}
            ttsApiUrl={isUser ? undefined : ttsApiUrl}
            ttsStorageId={isUser ? undefined : ttsStorageId}
            hideTts={isUser}
            // Light-on-dark icons belong to the built-in solid blue user bubble;
            // a bubbleClassName replaces that background with themed colors.
            variant={isUser && !bubbleClassName && !flush ? 'on-dark' : 'default'}
            align={isUser ? 'end' : 'start'}
            onPlayAudio={isUser ? undefined : onPlayAudio}
          />
        )}
      </div>
    </div>
  );
});
