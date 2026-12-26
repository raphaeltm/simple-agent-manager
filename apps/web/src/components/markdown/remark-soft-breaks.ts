/**
 * A remark plugin: a line break someone typed inside a paragraph is a line break.
 *
 * Markdown reads a single newline as a space. A person writing a short reply means the break,
 * so each newline in running text becomes a `break` node. Code keeps its own lines (a code node
 * has no text children), and a blank line still starts a new paragraph. Working on the parsed
 * tree covers every place text can sit: a paragraph, a list item, a paragraph that also holds
 * an embedded file.
 */
/** The parts of a markdown tree node this plugin reads; `mdast` is not a dependency here. */
interface MarkdownNode {
  type: string;
  value?: string;
  children?: MarkdownNode[];
}

function splitLines(text: string): MarkdownNode[] {
  return text.split('\n').flatMap((line, index) => {
    const node: MarkdownNode = { type: 'text', value: line };
    return index === 0 ? [node] : [{ type: 'break' }, node];
  });
}

function visit(node: MarkdownNode): void {
  if (!node.children) return;
  node.children = node.children.flatMap((child) => {
    if (child.type === 'text' && child.value?.includes('\n')) return splitLines(child.value);
    visit(child);
    return [child];
  });
}

export function remarkSoftBreaks() {
  return (tree: MarkdownNode): void => visit(tree);
}
