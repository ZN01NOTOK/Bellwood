DROP INDEX messages_in_flight;
CREATE INDEX messages_in_flight ON messages (session_id, sender) WHERE status IN ('delivered', 'processing');
