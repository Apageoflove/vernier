/** Resolve the same local Playwright and Chromium installations as the workbench. */
import assert from 'node:assert/strict';
import { statSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { localChromium } from '../../src/workbench/preview-chromium.ts';
import { requirePlaywrightRoot } from '../workbench/playwright-root.mjs';

/** Fail explicitly before a test can launch Playwright's own default browser. */
export async function browserRuntime() {
  const root = requirePlaywrightRoot();
  const executablePath = localChromium();
  assert.ok(executablePath && statSync(executablePath, { throwIfNoEntry: false })?.isFile(),
    'Chromium executable not found. Set HARNESS_LOCAL_UI_CHROMIUM to an installed browser executable.');
  const entry = join(root, 'playwright', 'node_modules', 'playwright', 'index.mjs');
  const { chromium } = await import(pathToFileURL(entry).href);
  return { chromium, executablePath };
}
