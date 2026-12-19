/* Shared lookup for the local Playwright install used by Workbench browser tests. */
import assert from 'node:assert/strict';
import { findPlaywrightRoot } from '../../src/platform.ts';

/** Return the Playwright tools root, failing with setup guidance when it cannot be found. */
export function requirePlaywrightRoot() {
  const root = findPlaywrightRoot();
  assert.ok(root, 'Playwright tools root not found. Set HARNESS_PLAYWRIGHT_ROOT to a directory containing playwright/node_modules/@playwright/test and browsers/.');
  return root;
}
