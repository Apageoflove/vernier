import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { constants, createReadStream } from 'node:fs';
import { copyFile, mkdir, mkdtemp, rename, rm, stat, writeFile } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { KNOWLEDGE_MODEL, KNOWLEDGE_RUNTIME } from './knowledge-vector.ts';
import { childEnv } from './child-env.ts';

async function checksum(file: string, algorithm: string, encoding: 'hex' | 'base64') {
  const hash = createHash(algorithm);
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest(encoding);
}

function selectedEntry(name: string, entry: string): boolean {
  if (!/^package\/(?:[\w.-]+\/)*[\w.-]+$/.test(entry) || entry.split('/').some(part => part === '..' || part === '.')) return false;
  if (/^package\/(?:package\.json|README\.md|LICENSE(?:\.txt)?|NOTICE(?:\.txt)?)$/i.test(entry)) return true;
  if (name === '@huggingface/tokenizers') return entry === 'package/dist/tokenizers.cjs';
  if (name === 'onnxruntime-common') return /^package\/dist\/cjs\/.*\.(?:js|json)$/.test(entry);
  return /^package\/dist\/.*\.js$/.test(entry) || /^package\/bin\/napi-v6\/win32\/x64\/(?:onnxruntime\.dll|onnxruntime_binding\.node)$/.test(entry);
}

/** Build a sidecar for electron-builder afterPack. Inputs are public, pinned release artifacts supplied offline. */
export async function prepareWindowsKnowledgeBundle(options: { archives: string; model: string; notices: string; destination: string }): Promise<void> {
  const destination = resolve(options.destination);
  if (await stat(destination).catch(error => {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  })) throw new Error(`Knowledge vector output already exists: ${destination}`);
  await mkdir(dirname(destination), { recursive: true });
  const temporary = await mkdtemp(`${destination}-staging-`);
  try {
    const models = join(temporary, 'model');
    await mkdir(models);
    for (const [name, spec] of Object.entries(KNOWLEDGE_MODEL.files)) {
      const source = join(options.model, name);
      if ((await stat(source)).size !== spec.bytes || await checksum(source, 'sha256', 'hex') !== spec.sha256) throw new Error(`Model verification failed: ${name}`);
      await copyFile(source, join(models, name), constants.COPYFILE_EXCL);
    }
    for (const [name, spec] of Object.entries(KNOWLEDGE_RUNTIME)) {
      const archive = join(options.archives, basename(name) + '.tgz');
      if (await checksum(archive, 'sha512', 'base64') !== spec.sha512) throw new Error(`Archive verification failed: ${name}`);
      const directory = join(temporary, 'node_modules', name);
      await mkdir(directory, { recursive: true });
      const entries = execFileSync('tar.exe', ['-tf', archive], { encoding: 'utf8', windowsHide: true, env: childEnv(process.env) }).trim().split(/\r?\n/)
        .filter(entry => selectedEntry(name, entry));
      execFileSync('tar.exe', ['-xzf', archive, '--strip-components', '1', '-C', directory, ...entries], { windowsHide: true, env: childEnv(process.env) });
    }
    const notices = join(temporary, 'licenses');
    await mkdir(notices);
    const licenseHashes = {
      // LICENSE and ThirdPartyNotices.txt from Microsoft's signed Microsoft.ML.OnnxRuntime 1.22.0 NuGet package.
      'ONNXRuntime-LICENSE.txt': 'c250d6278f0b47a6439fb7592b08b58a55eb9f535aa49a1db63211c3f982b674',
      'ONNXRuntime-ThirdPartyNotices.txt': 'e00f828e0a33de591a355ae6606d2625f5758da7d2c844db7821c9dd3e3647b6',
      // https://raw.githubusercontent.com/microsoft/unilm/0e31c7c09737df491e7ff74ded19614b884c52b4/LICENSE
      'multilingual-e5-small-LICENSE.txt': '904dc4d8749877f1dba1cda48200d2462dccbeb7c134d5e4ef6fa75e0198c8fe',
    };
    for (const [name, expected] of Object.entries(licenseHashes)) {
      const from = join(options.notices, name);
      if (await checksum(from, 'sha256', 'hex') !== expected) throw new Error(`Redistribution notice verification failed: ${name}`);
      await copyFile(from, join(notices, name), constants.COPYFILE_EXCL);
    }
    await writeFile(join(notices, 'knowledge-model-provenance.json'), JSON.stringify({ model: KNOWLEDGE_MODEL, packages: KNOWLEDGE_RUNTIME }, null, 2) + '\n', { flag: 'wx' });
    await rename(temporary, destination);
  } finally {
    await rm(temporary, { force: true, recursive: true });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const [archives, model, notices, destination] = process.argv.slice(2);
  if (!archives || !model || !notices || !destination) throw new Error('Usage: node knowledge-vector-package.ts <archives> <model> <notices> <new-destination>');
  await prepareWindowsKnowledgeBundle({ archives, model, notices, destination });
}
