-- Durable before/after snapshots for workspace transaction audit history.
ALTER TABLE qivora_workspace_sync_changes
  ADD COLUMN IF NOT EXISTS before_data JSONB,
  ADD COLUMN IF NOT EXISTS after_data JSONB,
  ADD COLUMN IF NOT EXISTS event_type TEXT;
CREATE INDEX IF NOT EXISTS qivora_workspace_sync_changes_history
  ON qivora_workspace_sync_changes(space_id,collection,cursor DESC);
