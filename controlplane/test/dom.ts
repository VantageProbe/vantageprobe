import assert from 'node:assert/strict';
import * as cheerio from 'cheerio';
import type { AnyNode } from 'domhandler';

// Assertions about a page by what it shows and which elements it has, not by how its markup happens to be written. A test that matches a
// regular expression against raw HTML breaks when an attribute moves, a space appears or a tag is renamed, though nothing a person sees
// has changed; these helpers look at elements and their text instead. The page is read the way a browser reads it (an HTML parser that
// follows the specification, so an unclosed <option> or <li> is understood as it is in a browser).

const load = (html: string) => cheerio.load(html);

const collapse = (s: string): string => s.replace(/\s+/g, ' ').trim();

// text of a set of nodes, with a space between elements as a browser shows them (so neighbouring cells or a bold name and its label do not run together)
function spaced(nodes: AnyNode[]): string {
  const words: string[] = [];
  const walk = (node: AnyNode): void => {
    if (node.type === 'text') words.push(node.data);
    else if ('children' in node) {
      words.push(' ');
      for (const child of node.children) walk(child);
      words.push(' ');
    }
  };
  for (const node of nodes) walk(node);
  return collapse(words.join(''));
}

/** What a person reading the page would see: the text of every element except scripts, styles and templates, with spaces collapsed. */
export function visibleText(html: string): string {
  const $ = load(html);
  $('script, style, template, head').remove();
  return spaced($.root().toArray());
}

export interface Found {
  text: string;
  attrs: Record<string, string>;
}

/** The elements that match a CSS selector, with their text and attributes. */
export function select(html: string, selector: string): Found[] {
  const $ = load(html);
  return $(selector)
    .toArray()
    .map((el) => ({ text: spaced([el]), attrs: { ...$(el).attr() } }));
}

const matches = (text: string, want: string | RegExp): boolean =>
  typeof want === 'string' ? text.includes(want) : want.test(text);

/** The page shows this text (a string is found anywhere in what is visible; a pattern is tested against it). */
export function assertText(html: string, want: string | RegExp, message?: string): void {
  const shown = visibleText(html);
  assert.ok(matches(shown, want), message ?? `the page does not show ${String(want)}`);
}

/** The page does not show this text. */
export function assertNoText(html: string, want: string | RegExp, message?: string): void {
  const shown = visibleText(html);
  assert.ok(
    !matches(shown, want),
    message ?? `the page shows ${String(want)}, which it should not`,
  );
}

/** The page has an element matching the selector, and when `text` is given, one whose text contains it. */
export function assertHas(
  html: string,
  selector: string,
  text?: string | RegExp,
  message?: string,
): void {
  const found = select(html, selector);
  const ok = text === undefined ? found.length > 0 : found.some((f) => matches(f.text, text));
  assert.ok(
    ok,
    message ??
      `no ${selector}${text === undefined ? '' : ` with ${String(text)}`} on the page (${found.length} ${selector} found)`,
  );
}

/** The page has no element matching the selector (with the text, when given). */
export function assertLacks(
  html: string,
  selector: string,
  text?: string | RegExp,
  message?: string,
): void {
  const found = select(html, selector);
  const bad = text === undefined ? found.length > 0 : found.some((f) => matches(f.text, text));
  assert.ok(
    !bad,
    message ??
      `${selector}${text === undefined ? '' : ` with ${String(text)}`} is on the page, and should not be`,
  );
}
