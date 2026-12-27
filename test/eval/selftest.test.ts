import { expect, it } from "vitest";
import { createSpecSchema } from "../../src/daemon/ledger/task-graphs/spec.ts";
import { SCENARIOS } from "./scenarios.ts";
import { isMemoryFamily } from "./scenarios/memory.ts";
import { SELF_TEST_SCRIPTS } from "./selftest-scripts.ts";
import { registerSelfTests } from "./selftest-suite.ts";

it("accepts the k1-install counterexample graph before the eval runs", () => {
  const script = SELF_TEST_SCRIPTS["k1-install"].negative({ workDir: "", shotsDir: "", preludeShotsDir: "" });
  const command = script.turns?.[0]?.steps?.[0];
  const json = command && "bash" in command ? command.bash.split("\n")[1] : undefined;
  if (json === undefined) throw new Error("The k1-install counterexample must submit a graph spec on stdin");
  const graph = createSpecSchema.parse(JSON.parse(json));
  expect(graph.nodes?.map((node) => node.key)).toEqual(["ok-approve", "setup", "ok-login", "ok-login2", "connect"]);
});

registerSelfTests(SCENARIOS.filter(({ id }) => !isMemoryFamily(id)));
