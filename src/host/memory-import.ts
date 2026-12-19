// Import operator-provided memory manifests with preview and human-authorized persistence.
import { createHash } from 'node:crypto';
import { lstatSync, readFileSync } from 'node:fs';

import { MemoryStore, type MemoryCandidateInput, type MemoryScope } from '../profile/memory.ts';
import { canonicalFile } from '../security/policy.ts';

const manifestLimit = 1_048_576;
const recordLimit = 100;
const manifestName = 'memory-manifest.json';
const recordFields = ['key', 'value', 'scope', 'source', 'observedAt'] as const;

export interface MemoryImportRecord {
  key: string;
  value: string;
  scope: MemoryScope;
  source: string;
  observedAt: string;
}

export interface MemoryImportPreview {
  kind: 'memory-import-preview';
  hash: string;
  count: number;
  records: MemoryImportRecord[];
}

export interface MemoryImportApplyInput {
  hash: string;
  confirmedBy: string;
  confirmedAt: string;
}

export interface MemoryImportApply {
  kind: 'memory-import-apply';
  hash: string;
  ids: string[];
}

/** Validate a runtime-local manifest without creating or modifying the memory database. */
export function previewMemoryImport(runtime: string, target: string): MemoryImportPreview {
  const { manifest, records } = loadManifest(runtime, target);
  return {
    kind: 'memory-import-preview',
    hash: manifestHash(manifest),
    count: records.length,
    records,
  };
}

/** Import validated candidates only after the approved manifest fingerprint still matches. */
export function applyMemoryImport(
  runtime: string,
  target: string,
  approval: MemoryImportApplyInput,
): MemoryImportApply {
  assertApproval(approval);
  const { manifest, records } = loadManifest(runtime, target);
  const currentHash = manifestHash(manifest);
  if (approval.hash !== currentHash) {
    throw new Error('memory import approval fingerprint does not match the current manifest');
  }

  const store = new MemoryStore(canonicalFile(runtime, 'memory.sqlite'));
  try {
    return {
      kind: 'memory-import-apply',
      hash: currentHash,
      ids: store.proposeMany(records.map((record) => ({ ...record, explicitUserConfirmation: false }))),
    };
  } finally {
    store.close();
  }
}

function manifestFile(runtime: string, target: string): string {
  if (target !== manifestName) {
    throw new Error(`memory manifest must be named ${manifestName}`);
  }
  return canonicalFile(runtime, target);
}

function loadManifest(runtime: string, target: string): { manifest: unknown; records: MemoryImportRecord[] } {
  const manifestPath = manifestFile(runtime, target);
  const metadata = lstatSync(manifestPath);
  if (!metadata.isFile() || metadata.isSymbolicLink()) {
    throw new Error('memory manifest must be a regular file');
  }
  if (metadata.size > manifestLimit) {
    throw new Error(`memory manifest exceeds ${manifestLimit} bytes`);
  }
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as unknown;
  return { manifest, records: validateManifest(manifest) };
}

function validateManifest(value: unknown): MemoryImportRecord[] {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('memory manifest must be an object');
  }
  if (Object.keys(value).length !== 2 || !Object.hasOwn(value, 'version') || !Object.hasOwn(value, 'records')) {
    throw new Error('memory manifest fields must be version and records');
  }
  const manifest = value as { version: unknown; records: unknown };
  if (manifest.version !== 1) {
    throw new Error('memory manifest version must be 1');
  }
  if (!Array.isArray(manifest.records)) {
    throw new Error('memory manifest records must be an array');
  }
  if (manifest.records.length > recordLimit) {
    throw new Error(`memory manifest must contain at most ${recordLimit} records`);
  }

  return manifest.records.map(validateRecord);
}

function validateRecord(value: unknown): MemoryImportRecord {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('memory manifest record must be an object');
  }
  if (Object.keys(value).length !== recordFields.length || recordFields.some((field) => !Object.hasOwn(value, field))) {
    throw new Error('memory manifest record fields must be key, value, scope, source, and observedAt');
  }
  const record = value as Record<string, unknown>;
  for (const field of recordFields) {
    if (typeof record[field] !== 'string') {
      throw new Error(`memory manifest record ${field} must be a string`);
    }
  }

  const candidate: MemoryCandidateInput = {
    key: record.key as string,
    value: record.value as string,
    scope: record.scope as MemoryScope,
    source: record.source as string,
    observedAt: record.observedAt as string,
    explicitUserConfirmation: false,
  };
  const reference = new MemoryStore(':memory:');
  try {
    reference.propose(candidate);
  } finally {
    reference.close();
  }
  return {
    key: candidate.key,
    value: candidate.value,
    scope: candidate.scope,
    source: candidate.source,
    observedAt: normalizedDate(candidate.observedAt),
  };
}

function normalizedDate(value: string): string {
  return new Date(Date.parse(value)).toISOString();
}

function manifestHash(manifest: unknown): string {
  return createHash('sha256').update(JSON.stringify(manifest), 'utf8').digest('hex');
}

function assertApproval(value: MemoryImportApplyInput): void {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('memory import approval must be an object');
  }
  if (Object.keys(value).length !== 3 || !Object.hasOwn(value, 'hash') || !Object.hasOwn(value, 'confirmedBy') || !Object.hasOwn(value, 'confirmedAt')) {
    throw new Error('memory import approval fields must be hash, confirmedBy, and confirmedAt');
  }
  if (typeof value.hash !== 'string' || !/^[a-f0-9]{64}$/.test(value.hash)) {
    throw new Error('memory import approval hash must be a lowercase sha256 fingerprint');
  }
  if (typeof value.confirmedBy !== 'string' || value.confirmedBy.length === 0 || value.confirmedBy.length > 100) {
    throw new Error('memory import confirmedBy must be a 1-100 character string');
  }
  if (typeof value.confirmedAt !== 'string') {
    throw new Error('memory import confirmedAt must be a timestamp');
  }
  const approvalTimestamp = Date.parse(value.confirmedAt);
  if (!Number.isFinite(approvalTimestamp)) {
    throw new Error('memory import confirmedAt must be a valid timestamp');
  }
  if (new Date(approvalTimestamp).toISOString() !== value.confirmedAt && new Date(approvalTimestamp).toISOString().slice(0, 19) + 'Z' !== value.confirmedAt) {
    throw new Error('memory import confirmedAt must be a UTC timestamp');
  }
}
