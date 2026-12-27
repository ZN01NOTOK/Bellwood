export const GRAPH_WORKER = `(EXISTS(SELECT 1 FROM graph_worker_evidence WHERE worker_id=w.id)
  OR (w.review_json IS NOT NULL AND NOT EXISTS(SELECT 1 FROM worker_review_requests WHERE worker_id=w.id)))`;

export const CURRENT_GROUP = `LEFT JOIN task_group_events membership ON membership.worker_id=w.id
  AND membership.kind='joined' AND membership.left_id IS NULL
  LEFT JOIN task_groups g ON g.id=membership.group_id AND g.pm_id=w.pm_id`;
