export const MAX_KNOWLEDGE_BYTES = 1024 * 1024;

export interface KnowledgeSection {
  headingPath: string[];
  startLine: number;
  endLine: number;
  startOffset: number;
  endOffset: number;
  text: string;
}

const targetSize = 1100;
const maxSize = 5600;

export function splitKnowledgeMarkdown(markdown: string): KnowledgeSection[] {
  const lines = markdown.match(/[^\r\n]*(?:\r\n|\r|\n)|[^\r\n]+$/g) ?? [];
  const offsets = [0];
  for (const line of lines) offsets.push(offsets.at(-1)! + line.length);
  const sections: KnowledgeSection[] = [];
  const headings: { depth: number; title: string }[] = [];
  let start = 0;
  let fence: string | undefined;
  function add(first: number, last: number, from = offsets[first]!, to = offsets[last]!) {
    const text = markdown.slice(from, to);
    if (text.trim()) sections.push({
      headingPath: headings.map(({ title }) => title), startLine: first + 1, endLine: last,
      startOffset: from, endOffset: to, text,
    });
  }

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!.replace(/\r?\n$|\r$/, '').replace(/^\uFEFF/, '');
    const marker = line.match(/^ {0,3}(`{3,}|~{3,})(.*)$/);
    const closing = Boolean(fence && marker?.[1]?.[0] === fence[0] && marker[1].length >= fence.length && !marker[2]?.trim());
    const nextLine = (lines[i + 1] ?? '').trimEnd();
    const setext = !fence && !marker && /^ {0,3}(=+|-+)\s*$/.exec(nextLine);
    const heading = !fence && /^ {0,3}(#{1,6})[ \t]+(.+)$/.exec(line);
    if (heading || (setext && line.length <= maxSize && /^ {0,3}\S/.test(line) && !/^\s*(?:[-*+]\s|>|\|)/.test(line))) {
      add(start, i);
      start = i;
      const depth = heading ? heading[1]!.length : setext && setext[1]![0] === '=' ? 1 : 2;
      const title = (heading ? heading[2]! : line).replace(/[ \t]+#+\s*$/, '').trim().slice(0, 240);
      while (headings.at(-1) && headings.at(-1)!.depth >= depth) headings.pop();
      headings.push({ depth, title });
      if (!heading) i++;
      if (lines[i]!.length <= maxSize) continue;
    }
    const size = offsets[i]! - offsets[start]!;
    const tableContinues = (lines[i - 1] ?? '').includes('|') && line.includes('|');
    if (i > start && (size + lines[i]!.length > maxSize || (size >= targetSize && !fence && !tableContinues))) {
      add(start, i);
      start = i;
    }
    if (closing) fence = undefined;
    else if (!fence && marker) fence = marker[1];
    if (lines[i]!.length > maxSize) {
      for (let offset = offsets[i]!; offset < offsets[i + 1]!;) {
        let end = Math.min(offset + maxSize, offsets[i + 1]!);
        if (end < offsets[i + 1]! && /[\uD800-\uDBFF]/.test(markdown[end - 1]!)) end--;
        add(i, i + 1, offset, end);
        offset = end;
      }
      start = i + 1;
    }
  }
  add(start, lines.length);
  return sections;
}

const segmenter = new Intl.Segmenter('zh', { granularity: 'word' });
const stopWords = new Set('a an and are by can does for how i in is it of or what when where which who why the to this that with you 是否 如何 怎么 什么 哪些 一个 可以 这个 那个 进行 使用 有 了 的 是 和 在 与 中 从 把 为 吗 呢 请'.split(' '));
const identifier = /[\p{L}\p{N}]+(?:(?:::|[_.-])[\p{L}\p{N}]+)+/gu;

export function knowledgeTerms(text: string): string[] {
  const normalized = text.normalize('NFKC').toLowerCase().replace(/\p{Default_Ignorable_Code_Point}/gu, '');
  const words = new Set<string>();
  for (const { segment, isWordLike } of segmenter.segment(normalized)) {
    if (!isWordLike || stopWords.has(segment)) continue;
    for (const word of segment.match(/[\p{L}\p{N}\p{M}]+/gu) ?? []) {
      if (!stopWords.has(word) && word.length < 512) words.add(word);
    }
  }
  for (const match of normalized.matchAll(identifier)) {
    // Represent punctuation-bearing identifiers as one FTS token.
    if (match[0].length < 160) words.add('zqid' + Buffer.from(match[0]).toString('hex'));
  }
  return [...words];
}
