/**
 * Escaping for untrusted text (target page selectors, route paths, LLM-written scenarios,
 * report labels) placed into Markdown reports. Untrusted text is always rendered as data on a
 * single line, so it can never open a heading, list, table row, link, HTML tag or code block.
 */

/** Collapse every line break so the value cannot start a new Markdown block. */
function toSingleLine(value: unknown): string {
  return String(value ?? '').replace(/[\r\n\u2028\u2029]+/g, ' ');
}

/**
 * Escapes untrusted text for an inline position (table cell, list item, heading text,
 * paragraph). Markdown punctuation is backslash-escaped, `<`/`>` become entities, and pipes are
 * escaped so a table row keeps its columns.
 */
export function escapeMarkdownText(value: unknown): string {
  return toSingleLine(value)
    .replace(/[\\`*_[\]#|~]/g, (ch) => `\\${ch}`)
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

/**
 * Renders untrusted text as an inline code span: the fence is longer than any backtick run in
 * the text and line breaks are collapsed. In a table cell pass `{ inTable: true }` so pipes are
 * escaped too (GFM splits table cells on `|` even inside code spans).
 */
export function markdownInlineCode(value: unknown, options: { inTable?: boolean } = {}): string {
  const single = toSingleLine(value);
  const text = options.inTable ? single.replace(/\|/g, '\\|') : single;
  let longestRun = 0;
  for (const run of text.match(/`+/g) ?? []) longestRun = Math.max(longestRun, run.length);
  const fence = '`'.repeat(longestRun + 1);
  const pad = text.startsWith('`') || text.endsWith('`') || text === '' ? ' ' : '';
  return `${fence}${pad}${text}${pad}${fence}`;
}
