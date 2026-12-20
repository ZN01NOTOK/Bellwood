import type { Db } from "../../store/index.ts";
import type { Execution } from "./exit-evidence.ts";

// Old graph bindings can disappear before their processes exit. No recovery barrier certifies coverage yet.
export const historyCovered: (db: Db, slot: string) => boolean = () => false;

// Only an exclusive driver with a fresh business-idle check can authorize a seal.
export const idleAndExclusive: (db: Db, slot: string, execution: Execution, fence: string) => boolean = () => false;

// No supported observer covers a Worker running without the outer sandbox yet.
export const observesUnsandboxed = (): boolean => false;
