CREATE INDEX IF NOT EXISTS messages_conversation_checklist ON messages(conversation_id, id) WHERE kind = 'checklist';
