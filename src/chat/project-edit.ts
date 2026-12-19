import { constants } from 'node:fs';
import { access, readFile, writeFile } from 'node:fs/promises';
import { createEditToolDefinition, type EditToolInput } from '../../../pi-agent/npm-global/node_modules/@earendil-works/pi-coding-agent/dist/index.js';

/** Keep pi's schema, legacy arguments, diff, batch validation and per-file mutation queue. */
export function projectEditTool(cwd: string, writeGuard?: (path: string, id: string, signal?: AbortSignal) => string | null) {
  const base = createEditToolDefinition(cwd);
  const execute: typeof base.execute = async (id, input, signal, update, ctx) => {
    const checked = (path: string) => {
      const reason = writeGuard?.(path, id, signal);
      if (reason) throw new Error(reason);
      return path;
    };
    let mixed: string | undefined;
    const tool = createEditToolDefinition(cwd, { operations: {
      access: path => access(checked(path), constants.R_OK | constants.W_OK),
      async readFile(path) {
        const bytes = await readFile(checked(path));
        const text = bytes.toString('utf8');
        if (text.includes('\r\n') && /(?<!\r)\n/.test(text)) mixed = text;
        return bytes;
      },
      async writeFile(path, content) {
        await writeFile(checked(path), mixed === undefined ? content : editMixed(mixed, input.edits));
      },
    } });
    return tool.execute(id, input, signal, update, ctx);
  };
  return { ...base, execute };
}

function editMixed(text: string, edits: EditToolInput['edits']): string {
  const bom = text.startsWith('\uFEFF') ? '\uFEFF' : '';
  const source = text.slice(bom.length);
  const normalized = source.replace(/\r\n?/g, '\n');
  const changes = edits.map(edit => {
    const needle = edit.oldText.replace(/\r\n?/g, '\n');
    const start = normalized.indexOf(needle);
    if (start < 0 || normalized.indexOf(needle, start + 1) !== -1) {
      throw new Error('混合换行文件需要唯一的精确匹配，请从 read 结果复制文本和缩进。');
    }
    return { start, end: start + needle.length, lines: edit.newText.split(/\r\n|\r|\n/) };
  }).sort((a, b) => a.start - b.start);

  // Consume original spans in normalized-offset order. Count a CRLF pair as one character.
  let raw = 0, normalizedOffset = 0;
  function take(to: number) {
    const from = raw;
    for (; normalizedOffset < to; normalizedOffset++, raw++) {
      if (source[raw] === '\r' && source[raw + 1] === '\n') raw++;
    }
    return source.slice(from, raw);
  }
  const result = [bom];
  for (const { start, end, lines } of changes) {
    result.push(take(start));
    const rawStart = raw;
    const endings = take(end).match(/\r\n|\r|\n/g) ?? [];
    if (new Set(endings).size > 1 && lines.length !== endings.length + 1) {
      throw new Error('匹配片段内有多种换行符且行数发生变化，请缩小范围或拆成多个精确编辑。');
    }
    const breaks = /\r\n|\r|\n/g;
    breaks.lastIndex = rawStart;
    const local = endings[0] ?? breaks.exec(source)?.[0] ?? source.match(/(?:\r\n|\r|\n)(?=[^\r\n]*$)/)?.[0] ?? '\n';
    for (const [i, line] of lines.entries()) result.push(i ? endings[i - 1] ?? local : '', line);
  }
  return result.join('') + source.slice(raw);
}
