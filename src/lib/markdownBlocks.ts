/** One run of top-level Markdown blocks. `literal` is data the parser must not see. */
export type MarkdownBlock = { text: string; literal: boolean };

/** Up to here a text stays in one part, which parses in a few milliseconds and keeps its elements
 *  when text is put before or between what the reader sees. Only what follows is cut further. */
const FIRST_BLOCK_CHARS = 12_000;
/** Below this a part is not worth a component of its own. */
const MIN_BLOCK_CHARS = 1_200;

/**
 * The most delimiters (`*`, `_`, `~`, brackets, backticks) one paragraph is parsed with. The
 * parser compares every closing delimiter with all the open ones before it, so its time grows with
 * the square of their number: 200 000 characters of minified code or globs without a line break
 * held the window for 46 seconds. Prose stays far below this; what exceeds it is data.
 */
export const MAX_PARAGRAPH_DELIMITERS = 1_500;

/** Nor is a paragraph of this length prose; it would be parsed again whole on every update. */
export const MAX_PARAGRAPH_CHARS = 20_000;

/** Opens a block that runs over blank lines until its closing line: code, or display math. */
const OPENS = /^(?:(`{3,})[^`]*|(~{3,}).*|(\${2,})[^$]*)$/;
/** A link definition or footnote, wherever its quotes and list items begin. */
const DEFINITION = /^(?:[ \t>]|[-*+][ \t]|\d{1,9}[.)][ \t])*\[(?:\\.|[^\]\\]){1,999}\]:/;
/** A label that continues on the next line, and that line. */
const LABEL_OPENS = /^(?:[ \t>]|[-*+][ \t]|\d{1,9}[.)][ \t])*\[(?:\\.|[^\]\\]){0,999}$/;
const LABEL_CLOSES = /^(?:\\.|[^\]\\]){0,999}\]:/;
/** Raw blocks that may continue over a blank line. */
const RAW_HTML = /^<(?:!|\?|pre|script|style|textarea)/i;
/** Raw blocks up to the next blank line, in which a fence is no fence. */
const HTML = /^<\/?[a-z]/i;
const LIST_ITEM = /^([-*+]|(\d{1,9})[.)])(?:[ \t]|$)/;
const THEMATIC_BREAK = /^(?:(?:\*[ \t]*){3,}|(?:-[ \t]*){3,}|(?:_[ \t]*){3,})$/;
/** A line whose inline content is parsed apart from the line before it. */
const OWN_CONTENT = /^(?:\t| {4}|\s*(?:[-*+]|\d{1,9}[.)])\s|\s*\||\s{0,3}#{1,6}\s)/;
/** After a blank line, one of these at the margin ends any list, quote or table above it. */
const NEW_TOP_LEVEL = /^(?:#{1,6}\s|`{3}|~{3}|\*\*|[^\s\-*+\d<[|:>#`~$!_=])/;

function countDelimiters(line: string): number {
  let count = 0;
  for (let index = 0; index < line.length; index += 1) {
    const code = line.charCodeAt(index);
    // * [ ] _ ` ~
    if (code === 42 || code === 91 || code === 93 || code === 95 || code === 96 || code === 126) count += 1;
  }
  return count;
}

/** Where a line's text begins, in columns, counted on from `column`. */
function indentOf(line: string, column = 0): { at: number; column: number } {
  let at = 0;
  for (; line[at] === ' ' || line[at] === '\t'; at += 1) column += line[at] === '\t' ? 4 - (column % 4) : 1;
  return { at, column };
}

/** Reads the lines of a document for what decides where it may be cut. */
class LineReader {
  /** The columns at which the content of the open list items begins, outermost first. */
  private items: number[] = [];
  private block: { mark: string; column: number } | null = null;
  /** The last line opened an item without content; a blank line after it ends the item. */
  private empty = false;
  private html = false;
  private label = false;
  /** The last line was text a paragraph may continue. */
  private text = false;
  /** The last line was indented code, which blank lines do not end. */
  private code = false;
  /** The last line was a quote in a list item. Whether the next one continues it depends on
   *  what the quote holds, which is not followed here. */
  private quote = false;
  /** Something refers across parts, or cannot be told without parsing: the text stays whole. */
  whole = false;
  /** This line ended an open block by leaving its list item. Parsed apart, the block would run to
   *  the end of its part and keep the blank lines there. */
  leaves = false;

  blank() {
    if (this.empty) this.items.pop();
    this.quote = this.empty = this.html = this.label = this.text = false;
  }

  /** What the line is: inside code or math, the opening of it, or anything else. */
  read(line: string): 'inside' | 'opens' | 'text' {
    let { at, column } = indentOf(line);
    this.leaves = false;
    if (this.block) {
      if (column >= this.block.column) {
        const { mark, column: base } = this.block;
        const close = line.slice(at);
        if (column - base < 4 && close.length >= mark.length && close === mark[0].repeat(close.length)) this.block = null;
        return 'inside';
      }
      // The list item ended, and the block with it.
      this.block = null;
      this.leaves = true;
    }
    if (this.label && LABEL_CLOSES.test(line) || DEFINITION.test(line)) this.whole = true;
    this.label = (this.label && !line.includes(']')) || LABEL_OPENS.test(line);
    const open = this.items.slice();
    while (this.items.length && column < this.items[this.items.length - 1]) this.items.pop();
    const left = open.length > this.items.length;
    /** Only a list that begins with 1, and with content, may begin under this. */
    let continues = (this.text || this.code) && !left;
    // Text under an item's text belongs to it without the indent, and leaves the item open.
    const lazy = this.text && left;
    const quoted = this.quote;
    const code = !this.text;
    this.code = this.quote = false;
    this.text = true;
    this.empty = false;
    let nested = false;
    for (;;) {
      const base = this.items[this.items.length - 1] ?? 0;
      const rest = line.slice(at);
      // Indented code, or more of the paragraph above.
      if (column - base >= 4) {
        if (lazy && !nested) this.items = open;
        if (quoted && left) this.whole = true;
        this.quote = quoted;
        this.code = code && !nested;
        this.text = !this.code;
        return 'text';
      }
      if (this.html && (LIST_ITEM.test(rest) || OPENS.test(rest))) this.whole = true;
      const item = THEMATIC_BREAK.test(rest) ? null : LIST_ITEM.exec(rest);
      if (item && !(continues && (rest.length === item[1].length || item[2] && Number(item[2]) !== 1))) {
        const mark = item[1].length;
        const inner = indentOf(rest.slice(mark), column + mark);
        const empty = mark + inner.at >= rest.length;
        const content = empty || inner.column - column - mark > 4 ? column + mark + 1 : inner.column;
        this.items.push(content);
        if (empty) {
          this.text = false;
          this.empty = true;
          return 'text';
        }
        at += mark + inner.at;
        column = inner.column;
        continues = false;
        nested = true;
        continue;
      }
      if (RAW_HTML.test(rest)) this.whole = true;
      const opened = OPENS.exec(rest);
      if (opened) {
        this.block = { mark: opened[1] ?? opened[2] ?? opened[3], column: base };
        this.text = false;
        return 'opens';
      }
      if (HTML.test(rest)) {
        this.html = true;
        // Some tags end the item's text, others continue it.
        if (lazy && !nested) this.whole = true;
      }
      if (quoted && left && !nested) this.whole = true;
      if (rest[0] === '>') this.quote = this.items.length > 0;
      if (/^(?:#{1,6}(?:\s|$)|>)/.test(rest) || THEMATIC_BREAK.test(rest)) this.text = false;
      else if (lazy && !nested) this.items = open;
      return 'text';
    }
  }
}

/**
 * Splits a document where parsing the parts one by one reads the same as parsing it whole. A
 * streamed text only ever changes its last part, so the parts before it need no second parse.
 * Texts with link definitions, footnotes or raw blocks refer across parts and stay in one.
 */
export function splitMarkdown(text: string): MarkdownBlock[] {
  return splitBlocks(text, false) ?? splitBlocks(text, true)!;
}

/** Null when the text turns out to need one parse and `whole` did not say so. */
function splitBlocks(text: string, whole: boolean): MarkdownBlock[] | null {
  const lines = new LineReader();
  const blocks: MarkdownBlock[] = [];
  /** Where the current part, and the current paragraph in it, begin. */
  let start = 0;
  let paragraph = 0;
  let delimiters = 0;
  let dense = false;
  let blank = false;
  const push = (from: number, to: number, literal = false) => {
    if (to > from) blocks.push({ text: text.slice(from, to), literal });
  };
  const endParagraph = (end: number) => {
    if (dense) {
      push(start, paragraph);
      push(paragraph, end, true);
      start = end;
    }
    dense = false;
    delimiters = 0;
  };
  for (let at = 0; at < text.length;) {
    let next = text.indexOf('\n', at);
    next = next < 0 ? text.length : next + 1;
    const line = text.slice(at, next).trimEnd();
    if (!line) {
      lines.blank();
      endParagraph(at);
      blank = true;
    } else {
      const kind = lines.read(line);
      if (lines.whole && !whole) return null;
      if (kind !== 'inside') {
        if (blank || at === 0) {
          if (!whole && !lines.leaves && at - start >= (start ? MIN_BLOCK_CHARS : FIRST_BLOCK_CHARS) && NEW_TOP_LEVEL.test(line)) {
            push(start, at);
            start = at;
          }
          paragraph = at;
        }
        if (kind === 'opens') endParagraph(at);
        else {
          if (OWN_CONTENT.test(line)) {
            // The items before this one are parsed; only the dense one is not.
            if (dense) endParagraph(at);
            if (!dense) { paragraph = at; delimiters = 0; }
          }
          delimiters += countDelimiters(line);
          if (delimiters > MAX_PARAGRAPH_DELIMITERS || next - paragraph > MAX_PARAGRAPH_CHARS) dense = true;
        }
      }
      blank = false;
    }
    at = next;
  }
  endParagraph(text.length);
  push(start, text.length);
  return blocks;
}

const LITERAL_PIECE_CHARS = 4_000;

/** Cuts literal text into pieces laid out on their own, so text arriving at the end does not lay
 *  out all of it again. Cuts at a line break or a space where there is one; growing text keeps
 *  every earlier cut. */
export function literalPieces(text: string): string[] {
  const pieces: string[] = [];
  let start = 0;
  while (text.length - start > LITERAL_PIECE_CHARS) {
    const window = text.slice(start, start + LITERAL_PIECE_CHARS);
    let length = window.lastIndexOf('\n') + 1 || window.lastIndexOf(' ') + 1 || LITERAL_PIECE_CHARS;
    // Never between the two halves of one character.
    if (/[\ud800-\udbff]/.test(window[length - 1])) length -= 1;
    pieces.push(text.slice(start, start + length));
    start += length;
  }
  pieces.push(text.slice(start));
  return pieces;
}
