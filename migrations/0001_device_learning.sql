CREATE TABLE IF NOT EXISTS device_learning (
  device_id TEXT PRIMARY KEY,
  payload TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_device_learning_updated_at ON device_learning(updated_at);
