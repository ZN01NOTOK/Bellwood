-- Earlier versions kept no record of a stop by hand. Whoever was last stopped as "user" and never ran again is treated as stopped,
-- including the few that were only steered. Running this once in a migration keeps later steered turns out of it.
INSERT INTO messages (conversation_id, sender, kind, text, meta, dedupe_key, created_at, updated_at)
SELECT c.id, 'system', 'text', 'Stopped by you',
       CASE WHEN w.id IS NULL THEN json_object('event', 'stopped', 'seq', 1) ELSE json_object('event', 'stopped', 'seq', 1, 'workerId', w.id) END,
       'system:' || c.id || ':stopped:1', unixepoch() * 1000, unixepoch() * 1000
  FROM conversations c
  JOIN turns t ON t.id = (SELECT max(id) FROM turns WHERE conversation_id = c.id)
  LEFT JOIN workers w ON w.worker_conversation_id = c.id
 WHERE t.stop_source = 'user'
   AND (c.kind = 'pm' OR (w.kind = 'task' AND w.status = 'open'))
ON CONFLICT (dedupe_key) DO NOTHING;
