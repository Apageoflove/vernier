/** Structural evidence from the original numbered manuscript and the visible answer. */
export type ParagraphCoverage = {
  itemId: string; sourceMessageId: string; source: string;
  anchors: string[][]; expected: string[]; delivered: string[]; uncertainty: string | null;
};
export type ManuscriptFile = { path: string; text: string | null };

// Brackets, a separator or a Chinese paragraph suffix distinguish a label from ordinary prose.
const marker = /^\s*(?:#{1,6}\s+)?(?:\*\*)?(?:[【\[]((?:P|段落|段)?\d{1,8}|第\d{1,8}段)[】\]]|(第\d{1,8}段)|(P\d{1,8})(?=[\s:：.)、]|$)|(\d{1,8})(?=[.)、]))(?:\*\*)?[.:：)、]?\s*(.*)$/iu;
function parseLine(line: string) {
  const match = marker.exec(line);
  return match ? { id: (match[1] ?? match[2] ?? match[3] ?? match[4]).toUpperCase(), body: match[5].trim() } : null;
}
export function manuscriptParts(text: string) {
  const lines = text.split(/\r?\n/);
  const first = lines.findIndex(line => parseLine(line) !== null);
  return { instruction: (first < 0 ? text : lines.slice(0,first).join('\n')).trim(), inline: first < 0 ? '' : lines.slice(first).join('\n') };
}
export function requestsCoverage(instruction: string) {
  const proof = /逐[段句]|每(?:一)?段|逐一/u.test(instruction) && /校对|校訂|校订|校阅|校改|纠错/u.test(instruction);
  const explicitLabels = /(?:保留|带上|标注|标明|附上|沿用|回传|返回|输出)[^。；\n]{0,12}(?:段落号|段号|段落编号|编号)/u.test(instruction);
  const orderedOutput = /(?:按|使用)[^。；\n]{0,8}(?:段落号|段号|编号)[^。；\n]{0,18}(?:返回|回传|输出|交付|给出)(?:[^。；\n]{0,8})(?:正文|全文|全稿|校对稿|每段)/u.test(instruction);
  const excludes = /(?:无需|无须|不用|不要|不必|不需要|省略|去掉|忽略).{0,12}(?:编号|段号|段落号)|(?:只|仅)(?:需|要)?(?:返回|输出|提供|给出|做)?(?:摘要|总结|概述|末段|最后|前\d|第\d|修改处|改动)/u;
  return proof && (explicitLabels || orderedOutput) && !excludes.test(instruction);
}
function normalized(text: string) {
  return text.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
}
// Retain small, distributed literal snippets. These can corroborate a labelled answer after a restart,
// without rereading a changed file or storing a second copy of the manuscript in the ledger.
function sourceAnchors(body: string) {
  const text = normalized(body);
  if (!text) return [];
  const width = Math.min(4, Math.max(1, Math.floor(text.length / 3)));
  return [...new Set(Array.from({ length: 7 }, (_, i) => {
    const start = Math.floor((text.length - width) * i / 6);
    return text.slice(start, start + width);
  }))];
}
function number(id: string) { return Number(/\d+/.exec(id)![0]); }
export function measureSource(itemId: string, sourceMessageId: string, inline: string, files: ManuscriptFile[], instruction: string): ParagraphCoverage {
  const source = files.length ? files.map(f=>f.path).join('、') : '消息正文';
  const record: ParagraphCoverage = { itemId, sourceMessageId, source, anchors: [], expected: [], delivered: [], uncertainty: null };
  const text = files.length ? files[0].text : inline;
  if (files.length > 1 || (files.length && inline)) record.uncertainty = '存在多个可能的稿件来源';
  else if (!text) record.uncertainty = '没有完整可读的文本稿件';
  else {
    const lines = text.trim().split(/\r?\n/);
    const ids = lines.flatMap(line => { const m = parseLine(line); return m ? [m.id] : []; });
    const declared = /(?:^|[^A-Z0-9])(P\d{1,8})\s*[】\]]?\s*[-–—~～至到]\s*[【\[]?\s*(P\d{1,8})(?!\d)/iu.exec(instruction);
    const prefix = ids[0]?.replace(/\d+/, '#');
    if (!ids.length || !parseLine(lines[0])) record.uncertainty = '无法确定完整稿件的起始段号';
    else if (declared && (declared[1].toUpperCase() !== ids[0] || declared[2].toUpperCase() !== ids.at(-1))) record.uncertainty = '用户指定的段号范围与稿件首尾不一致';
    else if (ids.some((id,i) => id.replace(/\d+/, '#') !== prefix || (i > 0 && number(id) !== number(ids[i-1])+1))) record.uncertainty = '源段号重复、跳号、倒序或格式混用';
    else {
      const bodies: string[][] = [];
      for (const line of lines) {
        const header = parseLine(line);
        if (header) bodies.push([header.body]); else bodies.at(-1)?.push(line);
      }
      record.anchors = bodies.map(body => sourceAnchors(body.join(' ')));
      if (record.anchors.some(a => !a.length)) record.uncertainty = '有段号缺少可比对的原文';
      else record.expected = ids;
    }
  }
  return record;
}
function hasBody(text: string) {
  // A list of labels, a numeric range or a status receipt is not a labelled text delivery.
  if (/^(?:至|到|[–—~～、,，-])\s*[【\[]?(?:P|第|段落|段)?\d/iu.test(text)) return false;
  const value = text.replace(/(?:\[|【)?(?:P|段)\d+(?:\]|】)?|第\d+段|[【\[]\d+[】\]]/giu,'').trim();
  const residue = value.toLowerCase().replace(/已经|全部|以上|本段|该段|此段|全文|均已|现已|我已|确认|完成|校对|核对|交付|审阅|处理|通过|无误|无修改|无需修改|无须修改|无改动|同上|省略|completed|checked|done|均|已|略|至|到/gu, '');
  return /[\p{L}]/u.test(residue);
}
export function observeDelivery(record: ParagraphCoverage, answer: string) {
  if (record.uncertainty) return;
  const indexes = new Map(record.expected.map((id,i) => [id, i]));
  const delivered = new Set(record.delivered);
  const sections = new Map<string,string[]>(), duplicates = new Set<string>();
  let lines: string[] | undefined;
  for (const line of answer.split(/\r?\n/)) {
    const m = parseLine(line);
    if (m) {
      if (sections.has(m.id)) duplicates.add(m.id);
      lines = [m.body]; sections.set(m.id, lines);
    } else if (line.trim()) lines?.push(line.trim());
    else lines = undefined;
  }
  for (const [id, body] of sections) {
    const index = indexes.get(id);
    const text = body.join(' ');
    if (index === undefined || duplicates.has(id) || !hasBody(text)) continue;
    const sample = normalized(text);
    if (record.anchors[index].some(anchor => sample.includes(anchor))) delivered.add(id);
  }
  record.delivered = record.expected.filter(id => delivered.has(id));
}
export function coverageComplete(r: ParagraphCoverage) { return !r.uncertainty && r.expected.length > 0 && r.delivered.length === r.expected.length; }
export function coverageReport(r: ParagraphCoverage) {
  if (r.uncertainty) return `段号覆盖无法核验（${r.source}）：${r.uncertainty}。请提供一份完整、编号唯一连续的稿件。`;
  const delivered = new Set(r.delivered);
  const missing = r.expected.filter(id => !delivered.has(id));
  const ranges: string[] = [];
  for (let i=0; i<missing.length; i++) {
    const first = missing[i];
    while (i+1 < missing.length && number(missing[i+1]) === number(missing[i])+1) i++;
    ranges.push(first === missing[i] ? first : `${first}–${missing[i]}`);
  }
  return `编号正文覆盖 ${r.delivered.length}/${r.expected.length}（${r.source}，${r.expected[0]}–${r.expected.at(-1)}）${ranges.length ? `；缺段：${ranges.join('、')}` : '；段号已齐'}。已计入的答复含对应段号和原文片段；大幅改写可能需人工核对。校对质量需另行核查。`;
}
