// Splits chat text into plain runs and web links. Only http(s) becomes a link, so a message can't
// carry a javascript: or data: URL that runs on click.

export type Run = { text: string; href?: string };

const URL_RE = /\bhttps?:\/\/[^\s<>"]+/gi;
/** Punctuation that usually ends the sentence, not the link. */
const TRAILING = new Set(".,;:!?'\"’”)]}");
const OPENER: Record<string, string> = { ")": "(", "]": "[", "}": "{" };

export function linkify(text: string): Run[] {
  const runs: Run[] = [];
  let at = 0;
  for (const match of text.matchAll(URL_RE)) {
    const url = trimEnd(match[0]);
    if (!isWebUrl(url)) continue;
    if (match.index > at) runs.push({ text: text.slice(at, match.index) });
    runs.push({ text: url, href: url });
    at = match.index + url.length;
  }
  if (at < text.length) runs.push({ text: text.slice(at) });
  return runs;
}

/** Drop sentence punctuation, but keep a closing bracket the link opened, as in "Foo_(bar)". */
function trimEnd(url: string): string {
  let end = url.length;
  while (end > 0 && TRAILING.has(url[end - 1]!)) {
    const c = url[end - 1]!;
    const open = OPENER[c];
    if (open && count(url.slice(0, end), open) >= count(url.slice(0, end), c)) break;
    end--;
  }
  return url.slice(0, end);
}

function count(s: string, c: string): number {
  return s.split(c).length - 1;
}

function isWebUrl(s: string): boolean {
  try {
    const u = new URL(s);
    return (u.protocol === "http:" || u.protocol === "https:") && u.hostname !== "";
  } catch {
    return false;
  }
}
