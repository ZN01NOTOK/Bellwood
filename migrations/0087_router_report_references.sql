CREATE TABLE IF NOT EXISTS router_report_references (
  item_id INTEGER PRIMARY KEY REFERENCES router_items(id) ON DELETE CASCADE,
  reference_version INTEGER NOT NULL CHECK(reference_version > 0),
  pm_created_at INTEGER NOT NULL
) STRICT;
