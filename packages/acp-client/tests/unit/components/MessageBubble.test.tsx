import { act, fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { MessageBubble } from '../../../src/components/MessageBubble';
import { setupRafMock } from '../helpers/raf-mock';

// Verify React.memo is applied (component has $$typeof for memo)
describe('MessageBubble memoization', () => {
  it('is wrapped in React.memo', () => {
    expect(typeof MessageBubble).toBe('object');
    expect((MessageBubble as { $$typeof?: symbol }).$$typeof).toBe(Symbol.for('react.memo'));
  });

  it('skips re-render when props are identical', () => {
    const { rerender, container } = render(<MessageBubble text="Hello" role="agent" />);
    const firstHtml = container.innerHTML;

    rerender(<MessageBubble text="Hello" role="agent" />);
    const secondHtml = container.innerHTML;

    expect(firstHtml).toBe(secondHtml);
  });
});

describe('MessageBubble', () => {
  describe('code blocks', () => {
    it('renders fenced code blocks with syntax highlighting (colored tokens)', () => {
      const markdown = '```typescript\nconst x = 42;\n```';
      const { container } = render(<MessageBubble text={markdown} role="agent" />);

      const pre = container.querySelector('pre');
      expect(pre).not.toBeNull();
      expect(pre!.className).toContain('overflow-x-auto');

      // prism-react-renderer produces <span> elements with inline styles for token colors
      const tokenSpans = pre!.querySelectorAll('span[style]');
      expect(tokenSpans.length).toBeGreaterThan(0);
    });

    it('renders line numbers in fenced code blocks', () => {
      const markdown = '```js\nconst a = 1;\nconst b = 2;\nconst c = 3;\n```';
      const { container } = render(<MessageBubble text={markdown} role="agent" />);

      const pre = container.querySelector('pre');
      expect(pre).not.toBeNull();

      // Line numbers are rendered as spans with the line number text
      expect(pre!.textContent).toContain('1');
      expect(pre!.textContent).toContain('2');
      expect(pre!.textContent).toContain('3');
    });

    it('does not double-wrap code blocks in nested <pre> elements', () => {
      const markdown = '```js\nconsole.log("hello");\n```';
      const { container } = render(<MessageBubble text={markdown} role="agent" />);

      const preElements = container.querySelectorAll('pre');
      // Should only have one <pre> (our custom one), not two (react-markdown + custom)
      expect(preElements.length).toBe(1);
    });

    it('renders inline code without <pre> wrapper', () => {
      const markdown = 'Use the `console.log` function';
      const { container } = render(<MessageBubble text={markdown} role="agent" />);

      const pre = container.querySelector('pre');
      expect(pre).toBeNull();

      const code = container.querySelector('code');
      expect(code).not.toBeNull();
      expect(code!.className).toContain('font-mono');
    });

    it('does not have overflow-hidden on the prose wrapper', () => {
      const markdown = '```\nsome code\n```';
      const { container } = render(<MessageBubble text={markdown} role="agent" />);

      const proseDiv = container.querySelector('.prose');
      expect(proseDiv).not.toBeNull();
      expect(proseDiv!.className).not.toContain('overflow-hidden');
    });

    it('applies Night Owl theme background and foreground to syntax-highlighted code blocks', () => {
      const markdown = '```python\nprint("hello")\n```';
      const { container } = render(<MessageBubble text={markdown} role="agent" />);

      const pre = container.querySelector('pre');
      expect(pre).not.toBeNull();
      // Night Owl theme uses #011627 as background (JSDOM normalizes to rgb)
      expect(pre!.style.background).toBe('rgb(1, 22, 39)');
      // Explicit light text color prevents dark-on-dark in light mode
      expect(pre!.style.color).toBe('rgb(214, 222, 235)');
    });

    it('uses explicit light text on language-less fenced code blocks', () => {
      const markdown = '```\nOn branch main\nnothing to commit\n```';
      const { container } = render(<MessageBubble text={markdown} role="agent" />);

      const pre = container.querySelector('pre');
      expect(pre).not.toBeNull();
      expect(pre!.style.background).toBe('rgb(1, 22, 39)');
      expect(pre!.style.color).toBe('rgb(214, 222, 235)');
    });

    it('renders a language-less fenced block as a <pre>, preserving line breaks', () => {
      // No language → no `language-*` class. The old `!match && !className`
      // test misclassified this as inline <code> and collapsed the newlines.
      const markdown = '```\nOn branch main\nnothing to commit\n```';
      const { container } = render(<MessageBubble text={markdown} role="agent" />);

      const pre = container.querySelector('pre');
      expect(pre).not.toBeNull();
      // Both lines survive AND the newline between them is preserved.
      expect(pre!.textContent).toContain('On branch main');
      expect(pre!.textContent).toContain('nothing to commit');
      expect(pre!.textContent).toContain('\n');
      expect(pre!.className).toContain('whitespace-pre');
    });

    it('does not render a multi-line language-less block as inline code', () => {
      const markdown = '```\nfirst line\nsecond line\n```';
      const { container } = render(<MessageBubble text={markdown} role="agent" />);

      // It must be a block (<pre>), never a standalone inline <code> pill.
      expect(container.querySelector('pre')).not.toBeNull();
      const code = container.querySelector('code');
      if (code) {
        // If a <code> exists at all, it must be inside the <pre>, not standalone.
        expect(code.closest('pre')).not.toBeNull();
      }
    });

    it('renders a multi-line language-less block as a <pre> for user messages too', () => {
      // makeCodeComponent is shared between user and agent roles, so the
      // block/inline classification must behave identically for user messages.
      const markdown = '```\nuser line one\nuser line two\n```';
      const { container } = render(<MessageBubble text={markdown} role="user" />);

      const pre = container.querySelector('pre');
      expect(pre).not.toBeNull();
      expect(pre!.textContent).toContain('user line one');
      expect(pre!.textContent).toContain('user line two');
      expect(pre!.textContent).toContain('\n');
    });

    it('renders a single-line language-less fenced block as inline <code>', () => {
      // Documents the new logic's edge case: a single-line language-less block
      // has its trailing newline stripped, so `code.includes('\n')` is false and
      // there is no language match → it renders inline. This is intentional
      // (single-line snippets read fine inline) and not a regression.
      const markdown = '```\ngit status\n```';
      const { container } = render(<MessageBubble text={markdown} role="agent" />);

      expect(container.querySelector('pre')).toBeNull();
      const code = container.querySelector('code');
      expect(code).not.toBeNull();
      expect(code!.textContent).toContain('git status');
    });
  });

  describe('inline code styling per role', () => {
    it('uses blue styling for inline code in user messages', () => {
      const { container } = render(<MessageBubble text="Use the `test` function" role="user" />);

      const code = container.querySelector('code');
      expect(code).not.toBeNull();
      expect(code!.className).toContain('bg-blue-500');
      expect(code!.className).toContain('text-blue-50');
    });

    it('uses gray styling for inline code in agent messages', () => {
      const { container } = render(<MessageBubble text="Use the `test` function" role="agent" />);

      const code = container.querySelector('code');
      expect(code).not.toBeNull();
      expect(code!.className).toContain('bg-gray-100');
      expect(code!.className).toContain('text-gray-800');
    });
  });

  describe('message alignment', () => {
    it('left-aligns agent messages', () => {
      const { container } = render(<MessageBubble text="Hello" role="agent" />);

      const outerDiv = container.firstElementChild;
      expect(outerDiv!.className).toContain('justify-start');
    });

    it('right-aligns user messages', () => {
      const { container } = render(<MessageBubble text="Hello" role="user" />);

      const outerDiv = container.firstElementChild;
      expect(outerDiv!.className).toContain('justify-end');
    });
  });

  describe('layout', () => {
    const container = (el: HTMLElement) => el.firstElementChild!.firstElementChild as HTMLElement;

    it('draws a bubble capped at 80% of the row by default', () => {
      const { container: root } = render(<MessageBubble text="Hello" role="agent" />);
      const box = container(root);
      expect(box.className).toContain('max-w-[80%]');
      expect(box.className).toContain('px-4');
      expect(box.className).toContain('border');
    });

    it('lays a flush message on the surface at the full row width', () => {
      const { container: root } = render(
        <MessageBubble text="Hello" role="agent" layout="flush" />
      );
      const box = container(root);
      expect(box.className).toContain('w-full');
      expect(box.className).not.toContain('max-w-[80%]');
      expect(box.className).not.toContain('px-4');
      expect(box.className).not.toContain('rounded-lg');
      // No built-in surface: no white card, no border.
      expect(box.className).not.toContain('bg-white');
      expect(box.className).not.toContain('border');
      expect(root.firstElementChild!.className).toContain('justify-start');
    });

    it('keeps a theme class on a flush message', () => {
      const { container: root } = render(
        <MessageBubble text="Hello" role="agent" layout="flush" bubbleClassName="glass-msg-agent" />
      );
      expect(container(root).className).toContain('glass-msg-agent');
      expect(container(root).className).not.toContain('max-w-[80%]');
    });

    it('does not give a flush user message the light-on-dark icons of the blue bubble', () => {
      render(<MessageBubble text="Hello" role="user" layout="flush" timestamp={1710288000000} />);
      expect(screen.getByLabelText('Message info').style.color).toBe('var(--sam-color-fg-muted)');
    });

    it('gives a flush message the default action palette', () => {
      render(<MessageBubble text="Hello" role="agent" layout="flush" timestamp={1710288000000} />);
      expect(screen.getByLabelText('Message info').style.color).toBe('var(--sam-color-fg-muted)');
    });
  });

  describe('streaming indicator', () => {
    it('shows streaming indicator when streaming is true', () => {
      const { container } = render(
        <MessageBubble text="thinking..." role="agent" streaming={true} />
      );

      const indicator = container.querySelector('.animate-pulse');
      expect(indicator).not.toBeNull();
    });

    it('hides streaming indicator when streaming is false', () => {
      const { container } = render(<MessageBubble text="done" role="agent" streaming={false} />);

      const indicator = container.querySelector('.animate-pulse');
      expect(indicator).toBeNull();
    });
  });

  describe('markdown features', () => {
    it('renders links with target=_blank', () => {
      const { container } = render(
        <MessageBubble text="Visit [example](https://example.com)" role="agent" />
      );

      const link = container.querySelector('a');
      expect(link).not.toBeNull();
      expect(link!.getAttribute('target')).toBe('_blank');
      expect(link!.getAttribute('rel')).toContain('noopener');
      expect(link!.textContent).toBe('example');
    });

    it('renders GFM tables', () => {
      const markdown = '| Col1 | Col2 |\n| --- | --- |\n| A | B |';
      const { container } = render(<MessageBubble text={markdown} role="agent" />);

      const table = container.querySelector('table');
      expect(table).not.toBeNull();
    });
  });

  describe('message actions', () => {
    beforeEach(() => {
      // Provide minimal speechSynthesis mock so the speaker button renders
      Object.defineProperty(window, 'speechSynthesis', {
        value: {
          speak: vi.fn(),
          cancel: vi.fn(),
          addEventListener: vi.fn(),
          removeEventListener: vi.fn(),
        },
        writable: true,
        configurable: true,
      });
      vi.stubGlobal(
        'SpeechSynthesisUtterance',
        class {
          text: string;
          onend: (() => void) | null = null;
          onerror: (() => void) | null = null;
          constructor(text: string) {
            this.text = text;
          }
        }
      );
      // Provide minimal clipboard mock so the copy button renders
      Object.defineProperty(navigator, 'clipboard', {
        value: { writeText: vi.fn().mockResolvedValue(undefined) },
        writable: true,
        configurable: true,
      });
    });

    it('shows action buttons for agent messages with timestamp', () => {
      render(<MessageBubble text="Hello" role="agent" timestamp={1710288000000} />);
      expect(screen.getByLabelText('Message info')).toBeTruthy();
      expect(screen.getByLabelText('Read aloud')).toBeTruthy();
      expect(screen.getByLabelText('Copy message')).toBeTruthy();
    });

    it('shows info and copy buttons for user messages with timestamp (no TTS)', () => {
      render(<MessageBubble text="Hello" role="user" timestamp={1710288000000} />);
      expect(screen.getByLabelText('Message info')).toBeTruthy();
      expect(screen.getByLabelText('Copy message')).toBeTruthy();
      expect(screen.queryByLabelText('Read aloud')).toBeNull();
    });

    it('does not show action buttons for streaming agent messages', () => {
      render(
        <MessageBubble text="thinking..." role="agent" streaming={true} timestamp={1710288000000} />
      );
      expect(screen.queryByLabelText('Message info')).toBeNull();
    });

    it('does not show action buttons when timestamp is not provided', () => {
      render(<MessageBubble text="Hello" role="agent" />);
      expect(screen.queryByLabelText('Message info')).toBeNull();
    });

    it('does not show action buttons when timestamp is 0 (epoch)', () => {
      render(<MessageBubble text="Hello" role="agent" timestamp={0} />);
      expect(screen.queryByLabelText('Message info')).toBeNull();
    });

    it('passes onPlayAudio to MessageActions for agent messages', () => {
      const onPlayAudio = vi.fn();
      render(
        <MessageBubble
          text="Agent response"
          role="agent"
          timestamp={1710288000000}
          onPlayAudio={onPlayAudio}
        />
      );

      // Speaker button should be present — click it
      fireEvent.click(screen.getByLabelText('Read aloud'));

      // Callback must have been called, not browser TTS
      expect(onPlayAudio).toHaveBeenCalledOnce();
    });

    it('does NOT pass onPlayAudio to MessageActions for user messages', () => {
      const onPlayAudio = vi.fn();
      render(
        <MessageBubble
          text="User message"
          role="user"
          timestamp={1710288000000}
          onPlayAudio={onPlayAudio}
        />
      );

      // User bubbles never have TTS — speaker button must not appear
      expect(screen.queryByLabelText('Read aloud')).toBeNull();
    });

    it('does not render inline AudioPlayer for agent messages when onPlayAudio is provided', () => {
      const onPlayAudio = vi.fn();
      render(
        <MessageBubble
          text="Agent response"
          role="agent"
          timestamp={1710288000000}
          onPlayAudio={onPlayAudio}
        />
      );

      fireEvent.click(screen.getByLabelText('Read aloud'));

      // Inline player must NOT appear — global player handles UI
      expect(screen.queryByRole('region', { name: 'Audio player' })).toBeNull();
    });

    it('puts user actions at the trailing edge, light-on-dark on the built-in blue bubble', () => {
      render(<MessageBubble text="Hello" role="user" timestamp={1710288000000} />);
      const info = screen.getByLabelText('Message info');
      expect(info.parentElement!.className).toContain('justify-end');
      expect(info.style.color).toBe('rgba(255, 255, 255, 0.7)');
    });

    it('gives a themed user bubble the theme palette, still at the trailing edge', () => {
      render(
        <MessageBubble
          text="Hello"
          role="user"
          timestamp={1710288000000}
          bubbleClassName="glass-msg-user"
        />
      );
      const info = screen.getByLabelText('Message info');
      expect(info.parentElement!.className).toContain('justify-end');
      expect(info.style.color).toBe('var(--sam-color-fg-muted)');

      fireEvent.click(info);
      expect(screen.getByRole('dialog').className).toContain('right-0');
    });

    it('keeps agent actions at the leading edge', () => {
      render(
        <MessageBubble
          text="Hello"
          role="agent"
          timestamp={1710288000000}
          layout="flush"
          bubbleClassName="glass-msg-agent"
        />
      );
      const info = screen.getByLabelText('Message info');
      expect(info.parentElement!.className).not.toContain('justify-end');
      expect(info.style.color).toBe('var(--sam-color-fg-muted)');
    });

    it('fades a just-sent user message in with info and copy already shown', () => {
      const { container } = render(
        <MessageBubble
          text="Sent"
          role="user"
          animated
          timestamp={1710288000000}
          bubbleClassName="glass-msg-user"
        />
      );
      expect(container.querySelectorAll('.char-fade')).toHaveLength(4);
      expect(screen.getByLabelText('Message info')).toBeTruthy();
      expect(screen.getByLabelText('Copy message')).toBeTruthy();
      expect(screen.queryByLabelText('Read aloud')).toBeNull();
    });

    it('keeps the user action row (and an open popover) mounted when the fade ends', () => {
      const props = {
        text: 'Sent',
        role: 'user' as const,
        timestamp: 1710288000000,
        bubbleClassName: 'glass-msg-user',
      };
      const { container, rerender } = render(<MessageBubble {...props} animated />);
      const info = screen.getByLabelText('Message info');
      fireEvent.click(info);
      expect(screen.getByRole('dialog')).toBeTruthy();

      rerender(<MessageBubble {...props} animated={false} />);
      expect(container.querySelectorAll('.char-fade')).toHaveLength(0);
      expect(screen.getByText('Sent')).toBeTruthy();
      expect(screen.getByLabelText('Message info')).toBe(info);
      expect(screen.getByRole('dialog')).toBeTruthy();
    });

    it('hides actions while an agent message is still animating in', () => {
      render(<MessageBubble text="typing" role="agent" animated timestamp={1710288000000} />);
      expect(screen.queryByLabelText('Message info')).toBeNull();
    });
  });

  describe('file path link interception', () => {
    it('renders file-path hrefs as clickable buttons when onFileClick is provided', () => {
      const onFileClick = vi.fn();
      const markdown = 'Check [src/main.ts](src/main.ts) for details';
      const { container } = render(
        <MessageBubble text={markdown} role="agent" onFileClick={onFileClick} />
      );

      // Should render a button, not an <a> tag, for the file path
      const button = container.querySelector('button');
      expect(button).not.toBeNull();
      expect(button!.textContent).toBe('src/main.ts');

      // No <a> tags for file paths
      const links = container.querySelectorAll('a');
      expect(links.length).toBe(0);

      // Click should call onFileClick
      fireEvent.click(button!);
      expect(onFileClick).toHaveBeenCalledWith('src/main.ts', null);
    });

    it('sets aria-label on file-path buttons for accessibility', () => {
      const onFileClick = vi.fn();
      const markdown = 'Check [src/main.ts](src/main.ts) for details';
      render(<MessageBubble text={markdown} role="agent" onFileClick={onFileClick} />);

      const button = screen.getByLabelText('Open src/main.ts in file browser');
      expect(button).toBeTruthy();
      expect(button.tagName).toBe('BUTTON');
    });

    it('parses line numbers from file path links', () => {
      const onFileClick = vi.fn();
      // Use a path with directory separator so markdown parser treats it as a link href
      const markdown = 'See [src/app.tsx:42](src/app.tsx:42)';
      const { container } = render(
        <MessageBubble text={markdown} role="agent" onFileClick={onFileClick} />
      );

      const button = container.querySelector('button');
      expect(button).not.toBeNull();
      fireEvent.click(button!);
      expect(onFileClick).toHaveBeenCalledWith('src/app.tsx', 42);
    });

    it('still opens http URLs in new tab even when onFileClick is provided', () => {
      const onFileClick = vi.fn();
      const markdown = 'Visit [example](https://example.com)';
      const { container } = render(
        <MessageBubble text={markdown} role="agent" onFileClick={onFileClick} />
      );

      const link = container.querySelector('a');
      expect(link).not.toBeNull();
      expect(link!.getAttribute('target')).toBe('_blank');
      expect(link!.getAttribute('href')).toBe('https://example.com');

      // No buttons for URLs
      const buttons = container.querySelectorAll('button');
      expect(buttons.length).toBe(0);
    });

    it('renders file paths as plain links when onFileClick is not provided', () => {
      const markdown = 'Check [src/main.ts](src/main.ts) for details';
      const { container } = render(<MessageBubble text={markdown} role="agent" />);

      // Without onFileClick, file paths render as normal <a> tags
      const link = container.querySelector('a');
      expect(link).not.toBeNull();
      expect(link!.getAttribute('target')).toBe('_blank');
    });

    it('does not intercept file paths in user messages', () => {
      const onFileClick = vi.fn();
      const markdown = 'Check [src/main.ts](src/main.ts)';
      const { container } = render(
        <MessageBubble text={markdown} role="user" onFileClick={onFileClick} />
      );

      // User messages always use the basic <a> renderer
      const link = container.querySelector('a');
      expect(link).not.toBeNull();
      expect(link!.getAttribute('target')).toBe('_blank');
    });
  });

  describe('overflow protection', () => {
    it('bubble container has min-w-0 but NOT overflow-hidden (popover must not be clipped)', () => {
      const { container } = render(<MessageBubble text="Hello" role="agent" />);

      const bubble = container.querySelector('.max-w-\\[80\\%\\]');
      expect(bubble).not.toBeNull();
      expect(bubble!.className).not.toContain('overflow-hidden');
      expect(bubble!.className).toContain('min-w-0');
    });

    it('prose wrapper has overflow-x-auto for horizontal scroll', () => {
      const { container } = render(<MessageBubble text="Hello" role="agent" />);

      const proseDiv = container.querySelector('.prose');
      expect(proseDiv).not.toBeNull();
      expect(proseDiv!.className).toContain('overflow-x-auto');
    });

    it('inline code has break-all for long file paths (agent)', () => {
      const longPath = '`/very/long/deeply/nested/path/to/some/file.tsx`';
      const { container } = render(<MessageBubble text={longPath} role="agent" />);

      const code = container.querySelector('code');
      expect(code).not.toBeNull();
      expect(code!.className).toContain('break-all');
    });

    it('inline code has break-all for long file paths (user)', () => {
      const longPath = '`/very/long/deeply/nested/path/to/some/file.tsx`';
      const { container } = render(<MessageBubble text={longPath} role="user" />);

      const code = container.querySelector('code');
      expect(code).not.toBeNull();
      expect(code!.className).toContain('break-all');
    });

    it('prose wrapper has break-words for general text overflow', () => {
      const { container } = render(<MessageBubble text="Hello" role="agent" />);

      const proseDiv = container.querySelector('.prose');
      expect(proseDiv).not.toBeNull();
      expect(proseDiv!.className).toContain('break-words');
    });
  });
});

/**
 * Tailwind's preflight zeroes the padding and removes the marker on every ul and ol, and
 * MessageBubble overrode neither — so a bulleted answer rendered as unindented run-on lines
 * in chat, the same bug the app's shared renderer had (idea 01M0JQBW9E0T5PJZXY0K72V9BX).
 */
describe('MessageBubble lists', () => {
  it('gives an agent’s bulleted list its bullets and its indent', () => {
    render(<MessageBubble text={'- first\n- second'} role="agent" />);
    const list = screen.getByRole('list');
    expect(list.tagName).toBe('UL');
    expect(list.className).toContain('list-disc');
    expect(list.className).toContain('pl-[22px]');
    expect(screen.getAllByRole('listitem')).toHaveLength(2);
  });

  it('numbers an agent’s ordered list', () => {
    render(<MessageBubble text={'1. first\n2. second'} role="agent" />);
    const list = screen.getByRole('list');
    expect(list.tagName).toBe('OL');
    expect(list.className).toContain('list-decimal');
  });

  it('does the same for what a person wrote', () => {
    render(<MessageBubble text={'- mine'} role="user" />);
    expect(screen.getByRole('list').className).toContain('list-disc');
  });

  it('does the same when file-path links are being intercepted', () => {
    render(<MessageBubble text={'- mine'} role="agent" onFileClick={() => {}} />);
    expect(screen.getByRole('list').className).toContain('list-disc');
  });
});

describe('MessageBubble after typing a reply', () => {
  // Constructs whose rendering depends on text far away from them, or on a later closing mark.
  const REPLY = [
    'See [the guide][guide], a footnote[^1] and <b>raw html</b>.',
    '1. one\n\n   still one\n   - nested\n\n2. two',
    '| a | b |\n| - | -: |\n| `x` | **y** |',
    '```ts\nconst fence = "```";\n\nconst after = 1;\n```',
    '~~~\nno language\n\n# not a heading\n~~~',
    '> quote\n>\n> - [x] done',
    '[guide]: https://example.com/guide\n\n[^1]: The note.\n\nAn unclosed **bold and `code',
  ].join('\n\n');

  it('ends up exactly as if the finished reply had been opened', () => {
    const raf = setupRafMock();
    const { container, rerender } = render(<MessageBubble text="" role="agent" animated />);
    for (let end = 7; end < REPLY.length + 7; end += 7) {
      rerender(<MessageBubble text={REPLY.slice(0, end)} role="agent" animated />);
      act(() => raf.advanceTime(60));
    }
    act(() => raf.advanceTime(1_100));
    const opened = render(<MessageBubble text={REPLY} role="agent" />);

    // Typed to the end while the turn is still running, and again once it has settled.
    expect(container.innerHTML).toBe(opened.container.innerHTML);
    rerender(<MessageBubble text={REPLY} role="agent" />);
    expect(container.innerHTML).toBe(opened.container.innerHTML);
    expect(container.querySelector('table')).not.toBeNull();
    expect(container.querySelectorAll('pre')).toHaveLength(2);
    // No wrapper around the blocks: the first and last block styles depend on it.
    expect(container.querySelector('.prose')?.firstElementChild?.tagName).toBe('P');
    vi.restoreAllMocks();
  });
});

describe('MessageBubble images', () => {
  const address = 'https://images.example.com/rates.png';
  const text = `Chart: ![Rates by region](${address})`;

  it('draws a markdown image by default, as a chat does', () => {
    const { container } = render(<MessageBubble text={text} role="agent" />);

    expect(container.querySelector('img')?.getAttribute('src')).toBe(address);
  });

  it.each(['agent', 'user'] as const)(
    'leaves it a link and requests nothing when images are links (%s)',
    (role) => {
      const { container } = render(<MessageBubble text={text} role={role} images="link" />);

      expect(container.querySelector('img')).toBeNull();
      const link = screen.getByRole('link', { name: 'Rates by region' });
      expect(link.getAttribute('href')).toBe(address);
      expect(link.getAttribute('rel')).toBe('noopener noreferrer');
    }
  );

  it('uses the address as the link words when the image has no caption', () => {
    render(<MessageBubble text={`![](${address})`} role="agent" images="link" />);

    expect(screen.getByRole('link', { name: address }).getAttribute('href')).toBe(address);
  });

  it('drops an image whose address is not safe to follow', () => {
    const { container } = render(
      <MessageBubble text="![run](javascript:alert(1))" role="agent" images="link" />
    );

    expect(container.querySelector('a')).toBeNull();
    expect(container.querySelector('img')).toBeNull();
    expect(container.textContent).toContain('run');
  });
});
