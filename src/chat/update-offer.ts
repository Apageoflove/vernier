/**
 * Read-only view of the staged desktop update, so the top-left button can say whether there is anything to install
 * instead of failing with a dialog after the click.
 *
 * The shell is the only component that may apply an update; this module never downloads, never writes, and never
 * starts anything. It reads the same offer file the shell reads and reports what it finds.
 */
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { dataRoot } from '../platform.ts';

export const UPDATE_OFFER_FILE = 'desktop-update.json';
const RECEIPT_FILE = 'receipt.json';
const RELEASE_ID = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const SHA256 = /^[a-f0-9]{64}$/;

export type UpdateOffer = {
  /** Whether a staged release is present and its receipt still matches the offered digest. */
  offered: boolean;
  releaseId?: string;
  receiptSha256?: string;
  /** Why nothing is offered, for the button's tooltip. */
  reason?: string;
};

/** What the staged offer looks like right now. A malformed or stale offer is reported as "nothing to install". */
export function desktopUpdateOffer(root: string = dataRoot()): UpdateOffer {
  const offerFile = join(root, UPDATE_OFFER_FILE);
  if (!existsSync(offerFile)) return { offered: false, reason: '没有暂存的新版本' };
  let offer: unknown;
  try { offer = JSON.parse(readFileSync(offerFile, 'utf8')); } catch { return { offered: false, reason: '更新文件无法解析' }; }
  const { schemaVersion, releaseId, receiptSha256 } = (offer ?? {}) as { schemaVersion?: unknown; releaseId?: unknown; receiptSha256?: unknown };
  if (schemaVersion !== 1 || typeof releaseId !== 'string' || !RELEASE_ID.test(releaseId) || typeof receiptSha256 !== 'string' || !SHA256.test(receiptSha256)) {
    return { offered: false, reason: '更新文件格式不符' };
  }
  const receiptFile = join(root, 'releases', releaseId, RECEIPT_FILE);
  if (!existsSync(receiptFile)) return { offered: false, reason: '暂存版本缺少回执' };
  const actual = createHash('sha256').update(readFileSync(receiptFile)).digest('hex');
  if (actual !== receiptSha256) return { offered: false, reason: '暂存版本的回执与更新文件不一致' };
  return { offered: true, releaseId, receiptSha256 };
}
