export const executionSchema = `
CREATE TABLE IF NOT EXISTS automation_execution_runs (
  run_id TEXT PRIMARY KEY,
  source TEXT NOT NULL,
  event_id TEXT NOT NULL,
  rule_id TEXT NOT NULL,
  rule_version INTEGER NOT NULL,
  rule_hash TEXT NOT NULL,
  plan_json TEXT NOT NULL,
  plan_digest TEXT NOT NULL,
  hop INTEGER NOT NULL,
  depth INTEGER NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('queued', 'running', 'waiting', 'completed', 'parked', 'circuit', 'failed')),
  step_index INTEGER NOT NULL DEFAULT 0,
  attempts INTEGER NOT NULL DEFAULT 0,
  revision INTEGER NOT NULL DEFAULT 0,
  ready_at INTEGER NOT NULL,
  lease_until INTEGER,
  FOREIGN KEY (source, event_id) REFERENCES automation_input_events (source, event_id),
  FOREIGN KEY (rule_id, rule_version) REFERENCES automation_rule_versions (rule_id, rule_version),
  CHECK ((state = 'running') = (lease_until IS NOT NULL))
) STRICT;
CREATE INDEX IF NOT EXISTS automation_execution_ready
  ON automation_execution_runs (ready_at, run_id) WHERE state = 'queued';
CREATE INDEX IF NOT EXISTS automation_execution_expired
  ON automation_execution_runs (lease_until, run_id) WHERE state = 'running';

CREATE TABLE IF NOT EXISTS automation_execution_approvals (
  run_id TEXT NOT NULL REFERENCES automation_execution_runs (run_id),
  step_index INTEGER NOT NULL,
  owner TEXT NOT NULL,
  step_id TEXT NOT NULL,
  digest TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending', 'approved', 'denied')),
  requested_at INTEGER NOT NULL,
  decided_at INTEGER,
  PRIMARY KEY (run_id, step_index),
  CHECK ((status = 'pending') = (decided_at IS NULL))
) STRICT;
CREATE INDEX IF NOT EXISTS automation_execution_inbox
  ON automation_execution_approvals (owner, requested_at, run_id, step_index) WHERE status = 'pending';

CREATE TABLE IF NOT EXISTS automation_execution_receipts (
  run_id TEXT NOT NULL REFERENCES automation_execution_runs (run_id),
  step_index INTEGER NOT NULL,
  step_key TEXT NOT NULL UNIQUE,
  claim_revision INTEGER NOT NULL,
  result_json TEXT NOT NULL,
  PRIMARY KEY (run_id, step_index)
) STRICT;

CREATE TABLE IF NOT EXISTS automation_execution_outbox (
  seq INTEGER PRIMARY KEY,
  event_key TEXT NOT NULL UNIQUE,
  run_id TEXT NOT NULL REFERENCES automation_execution_runs (run_id),
  revision INTEGER NOT NULL,
  occurred_at INTEGER NOT NULL,
  event_type TEXT NOT NULL,
  data_json TEXT NOT NULL,
  delivered INTEGER NOT NULL DEFAULT 0 CHECK (delivered IN (0, 1)),
  UNIQUE (run_id, revision)
) STRICT;
CREATE INDEX IF NOT EXISTS automation_execution_outbox_pending
  ON automation_execution_outbox (seq) WHERE delivered = 0;
`;
