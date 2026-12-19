import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { findPlaywrightRoot } from '../platform.ts';

export function localChromium() {
  if (process.env.HARNESS_LOCAL_UI_CHROMIUM) return process.env.HARNESS_LOCAL_UI_CHROMIUM;
  const root = findPlaywrightRoot();
  if (!root || !existsSync(join(root, 'browsers'))) return;
  const leaf = process.platform === 'win32' ? 'chrome-headless-shell-win64/chrome-headless-shell.exe' : 'chrome-headless-shell-linux64/chrome-headless-shell';
  return readdirSync(join(root, 'browsers')).filter(n => /^chromium_headless_shell-\d+$/.test(n))
    .sort((a,b) => Number(b.split('-').pop()) - Number(a.split('-').pop()))
    .map(n => join(root, 'browsers', n, leaf)).find(path => existsSync(path));
}
