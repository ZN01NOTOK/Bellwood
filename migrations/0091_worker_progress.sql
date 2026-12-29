CREATE INDEX messages_conversation_checklist ON messages(conversation_id, id) WHERE kind = 'checklist';

UPDATE messages SET status = 'stopped'
WHERE sender = 'system' AND status IN ('queued', 'delivered', 'processing')
  AND CASE WHEN json_valid(meta) THEN json_extract(meta, '$.event') = 'checklist.reminder' END;

UPDATE actions SET status = 'done'
WHERE type = 'session.send' AND status IN ('pending', 'running')
  AND EXISTS (
    SELECT 1 FROM messages WHERE id = CASE WHEN json_valid(actions.params) THEN json_extract(actions.params, '$.messageId') END
      AND sender = 'system'
      AND CASE WHEN json_valid(meta) THEN json_extract(meta, '$.event') = 'checklist.reminder' END
  );
