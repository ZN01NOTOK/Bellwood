import { expect, it } from "vitest";
import { artifactWithoutCheckpoint, readStoredArtifact, serializeArtifact, toTaskNode } from "./rows.ts";
import type { TaskNodeDbRow } from "./types.ts";

function makeRow(over: Partial<TaskNodeDbRow> = {}): TaskNodeDbRow {
  return {
    id: 1,
    graph_id: 1,
    node_key: "review",
    title: "Independent review",
    brief: null,
    role: null,
    vendor: null,
    model: null,
    effort: null,
    readonly: 0,
    max_time_ms: null,
    confirm: 0,
    review: 1,
    base: null,
    pm_note: null,
    status: "waiting",
    waiting_for: "pm",
    skipped: 0,
    sort_order: 0,
    active_worker_id: null,
    worker_ids_json: "[]",
    artifact_json: null,
    gate_question: null,
    gate_options_json: null,
    gate_summary_md: null,
    gate_recommended: null,
    gate_ask_message_id: null,
    decision_json: null,
    created_at: 1_000,
    updated_at: 2_000,
    ...over,
  };
}

it.each([
  { branch: 123, commit: "abc1234", expected: { commit: "abc1234" } },
  { branch: "topic", commit: [], expected: { branch: "topic" } },
])("preserves the valid delivery fields when clearing a checkpoint with branch $branch and commit $commit", ({ branch, commit, expected }) => {
  const artifact_json = JSON.stringify({ branch, commit, summary: "Ready", checkpointPending: true });
  const artifact = { ...expected, summary: "Ready" };

  expect(readStoredArtifact(artifact_json)).toEqual({ artifact, checkpointPending: true });
  expect(JSON.parse(artifactWithoutCheckpoint({ artifact_json })!)).toEqual(artifact);
});

it("persists waitReason (including flagged) alongside artifact fields and clears it on transition", () => {
  const raw = serializeArtifact({ summary: "Review found 2 issues", reviewVerdict: "FAIL" }, false, undefined, "review_failed");
  expect(readStoredArtifact(raw)).toEqual({
    artifact: { summary: "Review found 2 issues", reviewVerdict: "FAIL" },
    checkpointPending: false,
    waitReason: "review_failed",
  });
  expect(toTaskNode(makeRow({ artifact_json: raw })).waitReason).toBe("review_failed");
  expect(toTaskNode(makeRow({ status: "running", waiting_for: null, artifact_json: raw })).waitReason).toBeUndefined();
  expect(readStoredArtifact(artifactWithoutCheckpoint({ artifact_json: raw }))).toEqual({
    artifact: { summary: "Review found 2 issues", reviewVerdict: "FAIL" },
    checkpointPending: false,
  });

  const flaggedRaw = serializeArtifact({ summary: "Needs PM decision", reviewVerdict: "FAIL" }, false, undefined, "flagged");
  expect(readStoredArtifact(flaggedRaw)).toEqual({
    artifact: { summary: "Needs PM decision", reviewVerdict: "FAIL" },
    checkpointPending: false,
    waitReason: "flagged",
  });
  expect(toTaskNode(makeRow({ artifact_json: flaggedRaw })).waitReason).toBe("flagged");
  expect(toTaskNode(makeRow({ status: "done", waiting_for: null, artifact_json: flaggedRaw })).waitReason).toBeUndefined();
});

it("derives review_failed from legacy waiting-on-PM rows with reviewVerdict FAIL without waitReason", () => {
  const legacyRaw = JSON.stringify({ summary: "Legacy fail", reviewVerdict: "FAIL" });
  expect(toTaskNode(makeRow({ artifact_json: legacyRaw })).waitReason).toBe("review_failed");
  expect(toTaskNode(makeRow({ status: "done", waiting_for: null, artifact_json: legacyRaw })).waitReason).toBeUndefined();
  const checkpointRaw = JSON.stringify({ summary: "Checkpoint", reviewVerdict: "FAIL", checkpointPending: true });
  expect(toTaskNode(makeRow({ artifact_json: checkpointRaw })).waitReason).toBeUndefined();
});
