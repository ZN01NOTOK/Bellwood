import { SCENARIOS } from "./scenarios.ts";
import { isMemoryFamily } from "./scenarios/memory.ts";
import { registerSelfTests } from "./selftest-suite.ts";

registerSelfTests(SCENARIOS.filter(({ id }) => isMemoryFamily(id)));
