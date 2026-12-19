/** Resolve only explicit, local Markdown anchors. No link value is ever used as a filesystem path. */
import { splitKnowledgeMarkdown } from './knowledge-markdown.ts';

export type ReferenceTarget = { filename: string; heading: string };
const link = /(?<![!\\\[])(?:\[\[([^\[\]\r\n]{1,500})\]\]|\[[^\[\]\r\n]{1,240}\]\(([^()\r\n]{1,500})\))/gu;
const anchor = /^([\p{L}\p{N}_-][\p{L}\p{N}_ .-]{0,238}\.md)#([\p{L}\p{N}_ .-]{1,240})$/iu;

/** Scan from the start so a fence spanning section boundaries still suppresses examples. */
export function navigationTargets(markdown: string, start: number, end: number): ReferenceTarget[] {
  const targets = new Map<string,ReferenceTarget>();
  let fence = '', comment = false;
  for (const match of markdown.matchAll(/[^\r\n]+/g)) {
    if (match.index >= end) break;
    const line = match[0];
    const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (fence) {
      if (marker && marker[1]![0] === fence[0] && marker[1]!.length >= fence.length && !marker[2]!.trim()) fence = '';
      continue;
    }
    if (comment || line.includes('<!--')) {
      comment = line.lastIndexOf('-->') < line.lastIndexOf('<!--') || !line.includes('-->');
      continue;
    }
    if (marker) { fence = marker[1]!; continue; }
    if (match.index + line.length <= start || /^(?: {4}|\t)/.test(line) || !line.includes('[')) continue;
    const plain = line.replace(/(`+).*?\1/g, code => ' '.repeat(code.length));
    if (plain.includes('`')) continue;
    for (const found of plain.matchAll(link)) {
      const at = match.index + found.index;
      if (at < start || at + found[0].length > end) continue;
      const value = found[1] ?? found[2]!;
      const ref = anchor.exec(value);
      if (!ref || value.includes('..') || !ref[2]!.trim() || ref[2] !== ref[2]!.trim()) continue;
      targets.set(value,{filename:ref[1]!, heading:ref[2]});
      if (targets.size === 8) return [...targets.values()];
    }
  }
  return [...targets.values()];
}

/** Require a real heading, excluding later chunks which merely inherit its title. */
export function uniqueAnchor(markdown: string, heading: string) {
  const sections = splitKnowledgeMarkdown(markdown).filter(part => {
    if (part.headingPath.at(-1) !== heading) return false;
    const [first,second] = part.text.replace(/^\uFEFF/,'').split(/\r\n?|\n/,2);
    const title = /^ {0,3}#{1,6}[ \t]+(.+)$/.exec(first!)?.[1] ??
      (second && /^ {0,3}(?:=+|-+)\s*$/.test(second) ? first : undefined);
    return title?.replace(/[ \t]+#+\s*$/, '').trim() === heading;
  });
  return sections.length === 1 ? sections[0] : undefined;
}
