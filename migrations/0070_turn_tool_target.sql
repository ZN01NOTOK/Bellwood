-- 0070_turn_tool_target: record normalized workspace-relative file target on read/edit turn_tools rows for handoff navigation.
ALTER TABLE turn_tools ADD COLUMN target TEXT;
