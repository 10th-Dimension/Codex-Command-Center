-- Physical retention follows trusted receipt time, not producer event time.
-- Keep both generations covered so bounded cleanup can age out implausible
-- timestamps without scanning either raw-event table.
CREATE INDEX IF NOT EXISTS idx_codex_telemetry_events_received_at
  ON codex_telemetry_events(received_at ASC, id ASC);

CREATE INDEX IF NOT EXISTS idx_codex_telemetry_events_compact_received_at
  ON codex_telemetry_events_compact(received_at ASC, occurred_at ASC, id ASC);

PRAGMA optimize;
