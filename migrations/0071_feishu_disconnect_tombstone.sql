-- 0071_feishu_disconnect_tombstone: persist the latest Feishu disconnect tombstone across restarts so offline peers cannot resurrect stale credentials.
CREATE TABLE IF NOT EXISTS feishu_app_tombstone (
  id              INTEGER PRIMARY KEY CHECK (id = 1),
  disconnected_at INTEGER NOT NULL,
  dissolve_chats  INTEGER NOT NULL CHECK (dissolve_chats IN (0, 1))
) STRICT;
