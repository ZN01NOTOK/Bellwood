-- 0073_pm_plugin_legacy: projects that existed before vendor plugins became opt-in keep their plugin skills and MCP servers.
-- A marker row means unset plugins keep following the project's skill and MCP bases, as they did before. Projects created later get no row.
CREATE TABLE IF NOT EXISTS pm_plugin_legacy (
  pm_id INTEGER PRIMARY KEY REFERENCES pms (id) ON DELETE CASCADE
) STRICT;

INSERT OR IGNORE INTO pm_plugin_legacy (pm_id) SELECT id FROM pms;
