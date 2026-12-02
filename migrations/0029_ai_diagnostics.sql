-- Content-free operational metadata in the EXISTING document-assistant D1.
-- No document/user identifiers, source hashes, prompts, responses or raw errors.
-- Apply once, after checking the production schema and migration ledger.
ALTER TABLE document_ai_jobs ADD COLUMN diagnostic_task_id TEXT;
ALTER TABLE document_ai_jobs ADD COLUMN diagnostic_request_id TEXT;
ALTER TABLE document_ai_jobs ADD COLUMN diagnostic_request_origin TEXT NOT NULL DEFAULT 'unknown';
ALTER TABLE document_ai_jobs ADD COLUMN diagnostic_retry_origin TEXT NOT NULL DEFAULT 'unknown';

CREATE TABLE IF NOT EXISTS ai_inference_attempts (
  inference_id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL,
  request_id TEXT NOT NULL,
  provider TEXT NOT NULL CHECK(provider IN ('cloudflare','gemini')),
  model_id TEXT NOT NULL,
  request_origin TEXT NOT NULL CHECK(request_origin IN ('import','manual','unknown')),
  retry_origin TEXT NOT NULL CHECK(retry_origin IN ('none','manual','automatic','unknown')),
  attempt INTEGER NOT NULL CHECK(attempt>=1),
  started_at TEXT NOT NULL,
  finished_at TEXT,
  status TEXT NOT NULL CHECK(status IN ('started','timeout_uncertain','success','late_success','failed','superseded','not_dispatched')),
  dispatched INTEGER CHECK(dispatched IN (0,1)),
  duration_ms INTEGER,
  input_tokens INTEGER,
  output_tokens INTEGER,
  failure_code TEXT
);
CREATE INDEX IF NOT EXISTS idx_ai_inference_attempts_started ON ai_inference_attempts(started_at);
CREATE INDEX IF NOT EXISTS idx_ai_inference_attempts_request ON ai_inference_attempts(request_id,attempt);

-- One bounded row per UTC day. Each 288-character mask addresses a five-minute
-- scheduled time slot. It distinguishes arrival, completion and caught failure;
-- an absent bit is missing evidence, never proof that Cloudflare did not run it.
CREATE TABLE IF NOT EXISTS ai_cron_daily (
  day_utc TEXT PRIMARY KEY,
  started_slots TEXT NOT NULL CHECK(length(started_slots)=288),
  completed_slots TEXT NOT NULL CHECK(length(completed_slots)=288),
  failed_slots TEXT NOT NULL CHECK(length(failed_slots)=288),
  start_count INTEGER NOT NULL DEFAULT 0,
  finish_count INTEGER NOT NULL DEFAULT 0,
  failure_count INTEGER NOT NULL DEFAULT 0,
  processed_jobs INTEGER NOT NULL DEFAULT 0,
  total_duration_ms INTEGER NOT NULL DEFAULT 0,
  max_delay_ms INTEGER NOT NULL DEFAULT 0,
  last_started_at TEXT,
  last_finished_at TEXT
);
