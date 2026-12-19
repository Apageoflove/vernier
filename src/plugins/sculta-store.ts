// Host-only immutable revision packages. A directory rename publishes the complete checkpoint.
import { lstatSync, mkdirSync, mkdtempSync, readdirSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { checkGeometry, digest, pipeSource, regular, safeDirectory, type ScultaUnit } from './sculta-checks.ts';
import { scultaIdentity, type ScultaDiagnostics } from './sculta-mcp.ts';
import { validateGlb, validatePng } from './sculta-artifacts.ts';

export interface ScultaScene { root: string; projectId: string; sceneId: string; unit: ScultaUnit }
export interface ScultaFile { path: string; sha256: string }
export interface ScultaOutput { png: Buffer; glb: Buffer; diagnostics: ScultaDiagnostics }
export interface ScultaRevision {
  projectId: string; sceneId: string; jobId: string; revision: number; unit: ScultaUnit; size: number;
  manifest: ScultaFile; source: ScultaFile; checks: ScultaFile; png?: ScultaFile; glb?: ScultaFile;
  diagnostics?: ScultaDiagnostics; scripts: string[];
}
type Change = 'eval' | 'reset' | 'rollback' | 'undo';
const limits = {'scene.sculta':524288, 'checks.json':524288, 'quad.png':5 * 1024 * 1024, 'scene.glb':32 * 1024 * 1024};
type FileName = keyof typeof limits;

/** Bound persistent identifiers; they never become file names. */
export function identifier(s: string) {
  return typeof s === 'string' && /^[a-zA-Z0-9_-]{1,96}$/u.test(s);
}

/** Preserve edit boundaries for exact replay, with a readable standalone Pipe copy. */
function sourceFor(scripts: string[], unit: ScultaUnit) {
  if (!Array.isArray(scripts) || scripts.length > 64) throw Error('scene_limit');
  for (const code of scripts) pipeSource(code, unit);
  const source = 'units("' + unit + '")\n' + scripts.join('\n') + '\n';
  if (Buffer.byteLength(source) > 262144) throw Error('scene_limit');
  return source;
}

/** Project/scene-bound local history. No model paths or mutable pointer into a child process. */
export class ScultaStore {
  readonly scene: string;
  #config: ScultaScene;

  /** Bind the scene once, rejecting links and invalid units before creating a child. */
  constructor(config: ScultaScene) {
    if (!identifier(config.projectId) || !identifier(config.sceneId)) throw Error('invalid_scene');
    pipeSource('check', config.unit);
    const {projectId,sceneId,unit} = config;
    const root = safeDirectory(config.root);
    this.#config = {root, projectId, sceneId, unit};
    const path = join(root, 'sculta-' + digest(JSON.stringify([projectId,sceneId])));
    if (!lstatSync(path,{throwIfNoEntry:false})) mkdirSync(path);
    this.scene = safeDirectory(path);
  }

  /** Ignore unfinished staging directories after a crash. Never silently skip a damaged commit. */
  latest() {
    const revisions = readdirSync(safeDirectory(this.scene)).filter(name => /^r[1-9]\d*$/u.test(name));
    if (revisions.length && !revisions.includes('r' + revisions.length)) throw Error('damaged_revision');
    for (const name of revisions) if (Number(name.slice(1)) > revisions.length) throw Error('damaged_revision');
    return revisions.length;
  }

  /** Re-validate hashes and geometry before returning any local path or replaying any source. */
  read(revision: number): ScultaRevision {
    if (!Number.isSafeInteger(revision) || revision < 1 || revision > this.latest()) throw Error('unknown_revision');
    const dir = safeDirectory(join(this.scene, 'r' + revision));
    const path = join(dir, 'manifest.json');
    const bytes = regular(path, 2 * 1024 * 1024);
    const sha256 = digest(bytes);
    if (regular(join(dir,'manifest.sha256'), 64).toString() !== sha256) throw Error('damaged_revision');
    const m = JSON.parse(bytes.toString('utf8'));
    const {projectId,sceneId,unit} = this.#config;
    if (m.unit !== unit) throw Error('unit_mismatch');
    if (m.revision !== revision || m.projectId !== projectId || m.sceneId !== sceneId || !identifier(m.jobId)
      || JSON.stringify(m.engine) !== JSON.stringify(scultaIdentity)) throw Error('damaged_revision');
    const source = sourceFor(m.scripts, unit);
    if (digest(source) !== m.files['scene.sculta'] || JSON.stringify(m.scripts.map(digest)) !== JSON.stringify(m.inputHashes))
      throw Error('damaged_revision');
    const file = (name: FileName, verify?: (data: Buffer) => void) => {
      const path = join(dir, name);
      const bytes = regular(path, limits[name]);
      const sha256 = digest(bytes);
      if (m.files[name] !== sha256) throw Error('damaged_revision');
      verify?.(bytes);
      return {path,sha256};
    };
    let diagnostics: ScultaDiagnostics | undefined;
    const checks = file('checks.json', data => { diagnostics = JSON.parse(data.toString('utf8')) ?? undefined; });
    const result: ScultaRevision = {projectId, sceneId, unit, revision, jobId:m.jobId, size:m.size, scripts:m.scripts,
      source:file('scene.sculta'), checks, manifest:{path,sha256}};
    if (m.scripts.length) {
      if (!diagnostics || checkGeometry(diagnostics.inspection, diagnostics.lint, unit, true) !== diagnostics.engineRevision
        || diagnostics.engineRevision !== m.scripts.length) throw Error('damaged_revision');
      result.diagnostics = diagnostics;
      result.png = file('quad.png', data => validatePng(data, m.size));
      result.glb = file('scene.glb', data => validateGlb(data, unit));
    }
    return result;
  }

  /** Publish only complete, independently checked bytes. Use a new revision for all restorations. */
  commit(base: number, jobId: string, action: Change, scripts: string[], size: number, out?: ScultaOutput) {
    if (this.latest() !== base) throw Error('stale_revision');
    if (!identifier(jobId) || Boolean(out) !== Boolean(scripts.length)) throw Error('invalid_revision');
    const {projectId,sceneId,unit} = this.#config;
    const revision = base + 1;
    const source = sourceFor(scripts, unit);
    if (out) {
      validateGlb(out.glb, unit);
      validatePng(out.png, size);
      const d = out.diagnostics;
      if (checkGeometry(d.inspection, d.lint, unit, true) !== scripts.length || d.engineRevision !== scripts.length)
        throw Error('stale_export');
    }
    const staging = safeDirectory(mkdtempSync(join(this.scene, 'staging-')));
    const files: Partial<Record<FileName,string>> = {};
    const save = (name: FileName, data: string | Buffer) => {
      if (Buffer.byteLength(data) > limits[name]) throw Error('scene_limit');
      writeFileSync(join(staging, name), data, {flag:'wx',flush:true});
      files[name] = digest(data);
    };
    save('scene.sculta', source);
    save('checks.json', JSON.stringify(out?.diagnostics ?? null));
    if (out) { save('quad.png', out.png); save('scene.glb', out.glb); }
    const manifest = JSON.stringify({projectId, sceneId, revision, jobId, action, unit, size, engine:scultaIdentity,
      scripts, inputHashes:scripts.map(digest), files});
    writeFileSync(join(staging,'manifest.json'), manifest, {flag:'wx',flush:true});
    writeFileSync(join(staging,'manifest.sha256'), digest(manifest), {flag:'wx',flush:true});
    if (this.latest() !== base) throw Error('stale_revision');
    renameSync(staging, join(this.scene, 'r' + revision));
    return this.read(revision);
  }
}
