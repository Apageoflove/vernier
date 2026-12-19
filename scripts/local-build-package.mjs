// Fixed offline recipe. No config execution, package manager, Git, or candidate-provided build hooks.
import fs from 'node:fs';
import path from 'node:path';
import { checkVerifiedPackage, child, copyEntry, digestFile, directory, makeDirectory, packAsar, readBytes, scan, sha, stat, writeOnce } from './local-build-io.mjs';

const nativeCheck = Symbol('verified launch');
const recovery = Symbol('same-build recovery');

const recipe = '76ff8c8dbe1cb0e6ee09da6bc2c42f4169eb15c6bf7dd52bfae9a1bf48d0d8d7';
const harness = 'resources/backend/harness/';
const vector = harness + 'knowledge-vector-runtime';
const pi = 'resources/backend/pi-agent/npm-global/node_modules/@earendil-works/pi-coding-agent';
const shellName = 'resources/app.asar';
const electronFiles = new Set([
  'chrome_100_percent.pak', 'chrome_200_percent.pak', 'd3dcompiler_47.dll', 'dxcompiler.dll',
  'electron_wer.dll', 'ffmpeg.dll', 'icudtl.dat', 'LICENSE.electron.txt', 'LICENSES.chromium.html',
  'resources.pak', 'snapshot_blob.bin', 'trutina.exe', 'v8_context_snapshot.bin', 'version',
  'vk_swiftshader_icd.json', 'vk_swiftshader.dll', 'vulkan-1.dll', 'locales', 'resources',
  'resources/backend', 'resources/default_app.asar', 'resources/elevate.exe',
]);

/** Exclude diagnostics, tests, VCS data, private files and unrelated development trees. */
function includeSource(name) {
  return !/(^|\/)(?:\.git(?:hub)?|tests?|__tests__|node_modules|\.env(?:\..*)?|logs?|\.dev-data)(?:\/|$)|\.test\.|\.(?:log|pem|key|sqlite(?:-.*)?|db)$/i.test(name);
}

/** Never inherit an old shell, desktop override or old backend source from Electron. */
function includeRuntime(name) {
  if (name.startsWith('resources/backend/')) {
    return name === 'resources/backend/pi-agent' || name.startsWith('resources/backend/pi-agent/') ||
      name === 'resources/backend/harness' || name === vector || name.startsWith(vector + '/');
  }
  return electronFiles.has(name) || /^locales\/[a-zA-Z0-9_-]+\.pak$/.test(name);
}

/** Read only the reviewed literal files array. Loading this CJS module would run build scripts. */
function desktopFiles(source) {
  const root = child(source, 'desktop');
  const config = readBytes(child(root, 'electron-builder.config.cjs'));
  if (sha(config) !== recipe) throw new Error('unapproved desktop recipe');
  const list = config.toString().match(/^  files: \[(.*)\],\r?$/m)[1].split(', ').map(token => token.slice(1, -1));
  const names = [];
  for (const item of list) {
    if (item.startsWith('!')) continue;
    if (!item.includes('*')) names.push(item);
    else {
      if (!['pages/**', 'assets/tray/*.png'].includes(item)) throw new Error('unsupported recipe pattern');
      const prefix = item.slice(0, item.lastIndexOf('/'));
      const files = scan(child(root, prefix), name => includeSource(name) &&
        (item === 'pages/**' || /^[^/]+\.png$/.test(name)));
      if (!files.length) throw new Error('missing desktop assets: ' + item);
      for (const file of files) names.push(prefix + '/' + file.name);
    }
  }
  const entries = names.sort().map(name => [name, readBytes(child(root, name))]);
  if (JSON.parse(entries.find(([name]) => name === 'package.json')[1]).main !== 'main.js') {
    throw new Error('unexpected desktop entry point');
  }
  return packAsar(entries);
}

/** Include real tool bytes and dependency locks, independently of the package being built. */
function toolIdentity({ source, node }) {
  const scripts = fs.readdirSync(import.meta.dirname).filter(name => /^local-build.*\.mjs$/.test(name)).sort();
  const locks = ['desktop/package-lock.json', 'package-lock.json', 'pnpm-lock.yaml', 'yarn.lock']
    .filter(name => name.startsWith('desktop/') || stat(child(source, name)));
  return {
    recipe, node: digestFile(node), version: process.version,
    scripts: scripts.map(name => [name, digestFile(child(import.meta.dirname, name)).hash]),
    locks: locks.map(name => [name, digestFile(child(source, name)).hash]),
  };
}

/** Report only byte totals. The CLI throttles output even when the disk is very fast. */
function stage(layout, phase) {
  if (!layout.progress) return;
  let total = 0;
  layout.progress(phase, total);
  return bytes => layout.progress(phase, total += bytes);
}

/** Only the caller's pin can authenticate runtime entries from a generation's external seal. */
function sealedRuntime(layout, buildId, codeLength) {
  const evidence = seal(layout, { buildId });
  const root = child(layout.store, 'generations/' + buildId);
  if (!stat(evidence)) {
    if (layout[recovery]) {
      const { state } = layout[recovery];
      if ([state.current, state.previous, state.pending].some(item => item?.buildId === buildId)) {
        throw new Error('missing external seal for selected or pending generation');
      }
    } else if (stat(root)) throw new Error('incomplete generation: ' + buildId);
    return null;
  }
  if (!stat(root) && !layout[recovery]) throw new Error('damaged generation: ' + buildId);
  const bytes = readBytes(evidence);
  let data;
  try { data = JSON.parse(bytes); } catch { throw new Error('damaged external manifest'); }
  if (!Array.isArray(data?.files) || data.files.length <= codeLength + 1) throw new Error('damaged external manifest');
  // The fixed recipe appends the source entries, then app.asar. No paths from this file are opened.
  return data.files.slice(0, -(codeLength + 1));
}

/** Hash real application inputs first. A cache miss still needs an independently inspected base. */
function snapshot(layout, pinnedRuntime, approved) {
  const { source, base, store } = layout;
  directory(source);
  for (const input of [source, base]) {
    for (const [a, b] of [[input, store], [store, input]]) {
      const relative = path.relative(a, b);
      if (!relative || (!path.isAbsolute(relative) && !relative.startsWith('..' + path.sep))) {
        throw new Error('unsafe overlapping input and store');
      }
    }
  }
  const progress = stage(layout, 'source');
  const asar = desktopFiles(source);
  const code = ['src', 'workbench'].flatMap(prefix =>
    scan(child(source, prefix), includeSource, progress).map(entry => ({ ...entry, name: prefix + '/' + entry.name })));
  code.push({ name: 'package.json', ...digestFile(child(source, 'package.json')) });
  const shell = sha(asar);
  const fingerprint = pin => sha(JSON.stringify([pin, shell, code]));
  const cached = approved && sealedRuntime(layout, fingerprint(approved), code.length);
  const runtime = pinnedRuntime ?? cached ?? scan(base, includeRuntime, stage(layout, 'base'));
  stage(layout, 'trust');
  const trustId = sha(JSON.stringify([toolIdentity(layout), runtime]));
  if (approved && trustId !== approved) throw new Error('builder or dependencies differ from approved trust digest');
  const expected = [...runtime, ...code.map(entry => ({ ...entry, name: harness + entry.name })),
    { name: shellName, size: asar.length, hash: shell }];
  const hashes = new Map(expected.map(entry => [entry.name, entry.hash]));
  for (const name of ['trutina.exe', pi + '/package.json', vector + '/model/model_int8.onnx',
    vector + '/node_modules/onnxruntime-node/package.json', harness + 'src/cli.ts',
    harness + 'src/chat/engine.ts', harness + 'workbench/index.html']) {
    if (!hashes.has(name)) throw new Error('missing required input: ' + name);
  }
  const components = { shell, backend: hashes.get(harness + 'src/chat/engine.ts'),
    renderer: hashes.get(harness + 'workbench/index.html') };
  const buildId = fingerprint(trustId);
  const root = child(store, 'generations/' + buildId);
  const manifest = { buildId, trustId, components, files: expected };
  return { candidate: { buildId, trustId, root, components }, manifest, asar, runtime, code, fromSeal: !!cached };
}

/** Expose only a summary; signing authority belongs to the external launcher. */
export function inspect(layout) {
  return snapshot(layout).candidate;
}

/** Locate independent, write-once evidence outside the generation. */
function seal(layout, candidate) {
  return child(layout.store, 'manifests/' + candidate.buildId + '.json');
}

/** Reject extra files, missing files and bytes that do not match the source-derived recipe. */
function checkPackage(layout, { candidate, manifest, alternate }, partial = false) {
  if (!partial && layout[nativeCheck]) {
    const progress = stage(layout, 'package');
    checkVerifiedPackage(alternate ?? candidate.root, manifest.files, layout[nativeCheck]);
    progress?.(manifest.files.reduce((sum, file) => sum + file.size, 0));
    return new Set(manifest.files.map(file => file.name));
  }
  const expected = new Map(manifest.files.map(entry => [entry.name, entry.hash]));
  const problem = 'damaged generation: ' + candidate.buildId;
  // Validate even empty directories before resuming. A mismatched entry must prevent all writes.
  const folders = new Set();
  for (const name of expected.keys()) {
    let prefix = path.posix.dirname(name);
    while (prefix !== '.' && !folders.has(prefix)) {
      folders.add(prefix);
      prefix = path.posix.dirname(prefix);
    }
  }
  const found = scan(candidate.root, name => {
    if (!folders.has(name) && !expected.has(name)) throw new Error(problem);
    if (partial && stat(child(candidate.root, name))?.isDirectory() !== folders.has(name)) throw new Error(problem);
    return true;
  }, stage(layout, partial ? 'preflight' : 'package'));
  if ((!partial && found.length !== expected.size) || found.some(entry => expected.get(entry.name) !== entry.hash)) {
    throw new Error(problem);
  }
  return new Set(found.map(entry => entry.name));
}

/** Revalidate authority, snapshot and independent evidence on every launch or reuse. */
function verifySnapshot(layout, candidate, plan) {
  const evidence = seal(layout, candidate);
  if (!stat(evidence)) throw new Error('incomplete generation: ' + candidate.buildId);
  // Re-read the live source after the slow package scan to detect edits during verification.
  if (plan) checkPackage(layout, plan);
  const fresh = snapshot(layout, plan?.runtime);
  if (fresh.candidate.buildId !== candidate.buildId || fresh.candidate.root !== candidate.root ||
      fresh.candidate.trustId !== candidate.trustId) throw new Error('inputs changed during build or launch');
  if (!readBytes(evidence).equals(Buffer.from(JSON.stringify(fresh.manifest)))) throw new Error('damaged external manifest');
  if (!plan) checkPackage(layout, fresh);
  return fresh.candidate;
}

/** Full reinspection when no trusted process-local snapshot is available. */
export function verify(layout, candidate) {
  return verifySnapshot(layout, candidate);
}

/** Match the host relay schema without importing or executing application code. */
function routing(store) {
  const file = child(store, 'routing.json');
  try {
    if (!stat(file)) return undefined;
    const value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(readBytes(file, 4096)));
    const identifier = /^[a-z0-9][\w.-]{0,79}\/[a-z0-9][\w.:-]{0,118}$/iu;
    if (value?.version !== 1 || Object.keys(value).length !== 2 || !Array.isArray(value.order) ||
        value.order.length < 2 || value.order.length > 12 || new Set(value.order).size !== value.order.length ||
        value.order.some(id => typeof id !== 'string' || !identifier.test(id))) throw new Error('invalid order');
    return JSON.stringify({ version: 1, order: value.order });
  } catch (cause) {
    throw new Error('invalid or unsafe routing.json', { cause });
  }
}

/** Bind pre-spawn and trial checks to the builder's in-memory digests, never a candidate path. */
function prepared(layout, plan, reused) {
  const { candidate, manifest, policy } = plan;
  const launchInputs = ['trutina.exe', shellName, harness + 'src/cli.ts', harness + 'src/chat/engine.ts',
    harness + 'workbench/index.html', harness + 'package.json'];
  const critical = manifest.files.filter(entry => launchInputs.includes(entry.name));
  const root = plan.alternate ?? candidate.root;
  return {
    ...candidate, root, reused,
    /** Narrow the final launch race after process enumeration and the pending transaction. */
    checkStart() {
      for (const entry of critical) {
        if (digestFile(child(root, entry.name)).hash !== entry.hash) {
          throw new Error('damaged launch input: ' + entry.name);
        }
      }
      if (routing(layout.store) !== policy) throw new Error('routing.json changed before launch');
      return policy;
    },
    /** Re-hash the entire actual package plus current source within the shell's ready window.
     * The unused base copy is no longer an input once its bytes are pinned and copied. */
    checkTrial() {
      verifySnapshot(layout, candidate, plan);
    },
  };
}

/** Explicit package preparation always authenticates all bytes of the installed base. */
export function prepare(layout, trustId) {
  return prepareGeneration(layout, trustId, false);
}

/** Only the launch path may substitute a caller-authenticated runtime list for the unused base. */
export function prepareBoot(layout, trustId) {
  return prepareGeneration(layout, trustId, true);
}

/** Only the independently pinned startup strategy opts into native full-package scans. */
export function prepareVerifiedBoot(layout, trustId, invoke, guard) {
  if (typeof invoke !== 'function') throw new Error('missing trusted verifier');
  return prepareGeneration({ ...layout, [nativeCheck]: invoke, [recovery]: guard }, trustId, true);
}

/** The seal must be byte-for-byte the current recipe, independently reconstructed from source and base. */
function confirmInputs(layout, plan) {
  const rebuilt = snapshot(layout);
  const expected = Buffer.from(JSON.stringify(plan.manifest));
  if (!expected.equals(Buffer.from(JSON.stringify(rebuilt.manifest)))) throw new Error('inputs changed during recovery');
  if (!readBytes(seal(layout, plan.candidate)).equals(expected)) throw new Error('damaged external manifest');
  if (routing(layout.store) !== plan.policy) throw new Error('routing.json changed during recovery');
}

/** Catalogue only real approved paths. Include empty directories and identity changes in the recheck. */
function damagedSnapshot(layout, plan) {
  const root = plan.candidate.root;
  directory(path.dirname(root));
  if (!stat(root)) return 'missing';
  const expected = new Map(plan.manifest.files.map(entry => [entry.name, entry.hash]));
  const folders = new Set();
  for (const name of expected.keys()) {
    for (let i = name.indexOf('/'); i >= 0; i = name.indexOf('/', i + 1)) folders.add(name.slice(0, i));
  }
  const identities = [];
  /** Retain identity as well as the content hash across creation of the standby. */
  function remember(name, info) {
    identities.push([name, info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs].map(String));
  }
  remember('', directory(root));
  const actual = scan(root, name => {
    if (!expected.has(name) && !folders.has(name)) throw new Error('unexpected generation member');
    const info = stat(child(root, name));
    if (!info || info.isDirectory() !== folders.has(name)) throw new Error('unsafe generation member');
    remember(name, info);
    return true;
  }, stage(layout, 'recovery-scan'));
  if (actual.length === expected.size && actual.every(entry => entry.hash === expected.get(entry.name))) {
    throw new Error('verifier and recovery snapshot disagree');
  }
  return sha(JSON.stringify([identities, actual]));
}

/** Keep the original untouched. Publish a verified sibling only by a same-parent directory rename. */
function standby(layout, plan) {
  const { idle } = layout[recovery];
  const { root, buildId } = plan.candidate;
  const parent = child(layout.store, 'standby');
  const target = child(parent, buildId);
  idle();
  confirmInputs(layout, plan);
  const before = damagedSnapshot(layout, plan);
  if (stat(parent)) directory(parent);
  const exists = Boolean(stat(target));
  let scratch;
  if (!exists) {
    idle();
    makeDirectory(parent);
    scratch = fs.mkdtempSync(child(parent, buildId + '-'));
    directory(scratch);
    copyContents(layout, plan, new Set(), scratch);
    checkPackage(layout, { ...plan, alternate: scratch });
  }
  confirmInputs(layout, plan);
  if (damagedSnapshot(layout, plan) !== before) throw new Error('generation changed during recovery');
  if (before !== 'missing') {
    try { checkPackage(layout, plan); throw new Error('generation changed during recovery'); }
    catch (error) { if (error.code !== 'PACKAGE_CONTENT') throw error; }
  } else if (stat(root)) throw new Error('generation appeared during recovery');
  idle();
  if (!exists) {
    directory(parent);
    if (stat(target)) throw new Error('standby already exists');
    directory(scratch);
    fs.renameSync(scratch, target);
  }
  const selected = { ...plan, alternate: target };
  verifySnapshot(layout, plan.candidate, selected);
  idle();
  return { ...prepared(layout, selected, exists), recovery: 'same-build-standby' };
}

/** Never turn a missing or damaged seal into an implicit repair or a fallback build. */
function prepareGeneration(layout, trustId, allowSealed) {
  if (!/^[a-f0-9]{64}$/.test(trustId)) throw new Error('invalid trust digest');
  const policy = routing(layout.store);
  const plan = snapshot(layout, undefined, allowSealed ? trustId : undefined);
  plan.policy = policy;
  const { candidate } = plan;
  if (candidate.trustId !== trustId) throw new Error('builder or dependencies differ from approved trust digest');
  const { root } = candidate;
  const evidence = seal(layout, candidate);
  if (layout[recovery] && plan.fromSeal) {
    if (!readBytes(evidence).equals(Buffer.from(JSON.stringify(plan.manifest)))) throw new Error('damaged external manifest');
    if (!stat(root)) return standby(layout, plan);
    try { verifySnapshot(layout, candidate, plan); }
    catch (error) {
      if (error.code !== 'PACKAGE_CONTENT') throw error;
      return standby(layout, plan);
    }
    return prepared(layout, plan, true);
  }
  if (layout[recovery] && !plan.fromSeal) {
    const { idle } = layout[recovery];
    idle();
    if (stat(evidence)) throw new Error('unexpected seal during upgrade');
    if (stat(root)) {
      const present = checkPackage(layout, plan, true);
      // Also require native reparse, link, writer and final-path checks on every existing item.
      try { checkPackage(layout, plan); }
      catch (error) {
        if (error.code !== 'PACKAGE_CONTENT' || present.size === plan.manifest.files.length) throw error;
      }
      if (checkPackage(layout, plan, true).size !== present.size) throw new Error('upgrade subset changed');
      idle();
      return { ...complete(layout, plan, present), recovery: 'resumed-upgrade' };
    }
  }
  if (plan.fromSeal || stat(root) || stat(evidence)) {
    // Both the pre-spawn scan and ACK re-read every packaged byte. The base is never executed.
    verifySnapshot(layout, candidate, plan);
    return prepared(layout, plan, true);
  }
  makeDirectory(path.dirname(root));
  fs.mkdirSync(root);
  return complete(layout, plan, new Set());
}

/** Explicitly resume only the requested, unsealed generation. Never choose an interrupted tree by age. */
export function resume(layout, trustId, buildId) {
  if (!/^[a-f0-9]{64}$/.test(buildId) || !/^[a-f0-9]{64}$/.test(trustId)) throw new Error('invalid build or trust digest');
  const policy = routing(layout.store);
  const plan = snapshot(layout);
  plan.policy = policy;
  const { candidate } = plan;
  if (candidate.trustId !== trustId) throw new Error('builder or dependencies differ from approved trust digest');
  if (candidate.buildId !== buildId) throw new Error('inputs changed; resume ID mismatch');
  if (stat(seal(layout, candidate))) throw new Error('refusing to resume a sealed generation');
  if (!stat(candidate.root)) throw new Error('missing interrupted generation');
  const present = checkPackage(layout, plan, true);
  return { ...complete(layout, plan, present), resumed: true };
}

/** Copy from authenticated source and base only, never from a damaged generation. */
function copyContents(layout, plan, present, root) {
  const { runtime, code, asar } = plan;
  const progress = stage(layout, 'copy');
  for (const entry of runtime) if (!present.has(entry.name)) copyEntry(layout.base, root, entry, progress);
  for (const entry of code) {
    if (!present.has(harness + entry.name)) copyEntry(layout.source, child(root, 'resources/backend/harness'), entry, progress);
  }
  if (!present.has(shellName)) writeOnce(child(root, shellName), asar);
}

/** Exclusive output creation, full package verification and a fresh source/base snapshot precede the seal. */
function complete(layout, plan, present) {
  const { candidate, manifest } = plan;
  const { root } = candidate;
  const evidence = seal(layout, candidate);
  if (stat(evidence)) throw new Error('generation already sealed');
  copyContents(layout, plan, present, root);
  checkPackage(layout, plan);
  if (snapshot(layout).candidate.buildId !== candidate.buildId) throw new Error('inputs changed during build');
  if (layout[recovery]) {
    if (routing(layout.store) !== plan.policy) throw new Error('routing.json changed before sealing');
    layout[recovery].idle();
  }
  stage(layout, 'seal');
  writeOnce(evidence, JSON.stringify(manifest));
  return prepared(layout, plan, false);
}
