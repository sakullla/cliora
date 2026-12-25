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

const FENCE = /^ {0,3}(`{3,}(?=[^`]*$)|~{3,})/;
const DEFINITION = /^ {0,3}\[[^\]\n]{1,999}\]:/m;
/** Raw blocks that may continue over a blank line. */
const RAW_HTML = /^ {0,3}<(?:!|\?|pre|script|style|textarea)/im;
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

/**
 * Splits a document where parsing the parts one by one reads the same as parsing it whole. A
 * streamed text only ever changes its last part, so the parts before it need no second parse.
 * Texts with link definitions, footnotes or raw blocks refer across parts and stay in one.
 */
export function splitMarkdown(text: string): MarkdownBlock[] {
  const whole = DEFINITION.test(text) || RAW_HTML.test(text);
  const blocks: MarkdownBlock[] = [];
  /** Where the current part, and the current paragraph in it, begin. */
  let start = 0;
  let paragraph = 0;
  let delimiters = 0;
  let dense = false;
  let fence = '';
  let math = false;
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
    if (fence) {
      const close = line.trimStart();
      if (close.length >= fence.length && close === fence[0].repeat(close.length)) fence = '';
    } else if (math) {
      if (line.endsWith('$$')) math = false;
    } else if (!line) {
      endParagraph(at);
      blank = true;
    } else {
      if (blank || at === 0) {
        if (!whole && at - start >= (start ? MIN_BLOCK_CHARS : FIRST_BLOCK_CHARS) && NEW_TOP_LEVEL.test(line)) {
          push(start, at);
          start = at;
        }
        paragraph = at;
      }
      blank = false;
      const opened = FENCE.exec(line);
      if (opened) {
        endParagraph(at);
        fence = opened[1];
      } else if (/^ {0,3}\$\$/.test(line)) {
        math = !/\$\$.*\$\$$/.test(line);
      } else {
        if (OWN_CONTENT.test(line)) {
          // The items before this one are parsed; only the dense one is not.
          if (dense) endParagraph(at);
          if (!dense) { paragraph = at; delimiters = 0; }
        }
        delimiters += countDelimiters(line);
        if (delimiters > MAX_PARAGRAPH_DELIMITERS || next - paragraph > MAX_PARAGRAPH_CHARS) dense = true;
      }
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
