import { parentPort, workerData } from 'node:worker_threads';
import { DatabaseSync } from 'node:sqlite';
import { openRuleAdmission } from '../../src/automation/admission.ts';

const db = new DatabaseSync(workerData.path, { timeout: 4000 });
try {
  const { admit } = openRuleAdmission(db);
  const gate = new Int32Array(workerData.gate);
  parentPort!.postMessage('ready');
  if (Atomics.wait(gate, 0, 0, 4000) === 'timed-out') throw new Error('Writer start timed out');
  parentPort!.postMessage(admit(workerData.event, workerData.rules, workerData.at));
} finally {
  db.close();
}
