import { join } from "node:path";
import { insertSeedGraph, type SeedGraph } from "../../src/daemon/ledger/task-graph-fixture.ts";
import { openDatabase } from "../../src/daemon/store/index.ts";
import type { E2eEnv } from "./harness.ts";

/** Stores a graph an earlier version left behind. Nothing starts until an ordinary `hub graph` command runs its scheduler. */
export function storeOldGraph(env: E2eEnv, conversationId: number, spec: SeedGraph): number {
  const db = openDatabase(join(env.home, "state", "hub.sqlite"));
  try {
    const session = db.get<{ id: number }>("SELECT id FROM agent_sessions WHERE conversation_id = ? ORDER BY generation DESC LIMIT 1", conversationId)!;
    return insertSeedGraph(db, session.id, spec);
  } finally {
    db.close();
  }
}
