-- Legacy physical retention follows trusted receipt time, not producer event
-- time. Compact storage retains only its occurred_at-leading primary key;
-- normalization and bounded cleanup handle future compact timestamps.
CREATE INDEX IF NOT EXISTS idx_codex_telemetry_events_received_at
  ON codex_telemetry_events(received_at ASC, id ASC);

PRAGMA optimize;
