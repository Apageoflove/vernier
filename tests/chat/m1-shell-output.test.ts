import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { projectBashTool, projectPowerShellTool } from '../../src/chat/project-shell.ts';
import { tmpRoot, isWindows } from '../helpers/platform.ts';

for (const shell of isWindows ? ['powershell', 'bash'] : ['bash']) {
  for (const fail of ['none', 'open', 'write']) test(`${shell} keeps Unicode head and tail, spill failure=${fail}`, async t => {
    const dir = fs.mkdtempSync(join(tmpRoot, 'output-boundary-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const size = fail === 'write' ? 200000 : 22000;
    const expected = 'HEAD' + 'A😀B'.repeat(size) + 'TAIL';
    fs.writeFileSync(join(dir, 'output.cjs'), `process.stdout.write('HEAD' + 'A😀B'.repeat(${size}) + 'TAIL')`);
    let failures = 0;
    if (fail !== 'none') {
      const open = fs.openSync, write = fs.writeFileSync;
      let descriptor: number | undefined;
      const noSpace = () => { failures++; throw Object.assign(new Error('out of space'), {code: 'ENOSPC'}); };
      t.mock.method(fs, 'openSync', (...args: Parameters<typeof open>) => {
        if (!String(args[0]).startsWith(join(tmpdir(), 'pi-'))) return open(...args);
        if (fail === 'open') noSpace();
        descriptor = open(...args);
        return descriptor;
      });
      t.mock.method(fs, 'writeFileSync', (...args: Parameters<typeof write>) => {
        if (fail === 'write' && args[0] === descriptor) {
          write(descriptor!, 'partial');
          noSpace();
        }
        return write(...args);
      });
    }
    const tool = shell === 'bash' ? projectBashTool(dir) : projectPowerShellTool(dir);
    const run = (command: string) => tool.execute('tool', {command}, undefined, undefined, undefined!);
    const result = await run('node output.cjs');
    const path = result.details?.fullOutputPath;
    if (path) t.after(() => fs.rmSync(path, {force: true}));
    const text = result.content.find(part => part.type === 'text')!.text;
    const structured = result.structuredContent as {output: string; truncated: boolean; full_output_path?: string};
    assert.ok(text.includes('HEAD') && text.includes('TAIL'), 'preview must include both ends');
    assert.match(text, /omitted|截断/);
    assert.ok(text.isWellFormed() && !text.includes('�'));
    assert.equal(Buffer.from(text).toString('utf8'), text);
    if (fail !== 'none') {
      assert.equal(failures, 1);
      assert.equal(structured.full_output_path, undefined);
      assert.equal(structured.truncated, fail === 'write');
      assert.ok(structured.output.isWellFormed() && !structured.output.includes('�'));
      assert.equal(path, undefined);
      assert.doesNotMatch(text, /Full output:|pi-.*\.log/);
      assert.match(structured.output, /HEAD.*TAIL/s);
    } else {
      assert.equal(fs.readFileSync(path!, 'utf8'), expected);
      assert.equal(structured.output, expected);
    }
    assert.match((await run('echo next')).content.find(part => part.type === 'text')!.text, /next/);
  });
}
