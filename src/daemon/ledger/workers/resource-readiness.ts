import type { Db } from "../../store/index.ts";

// Old graph bindings can disappear before their processes exit. No recovery barrier certifies coverage yet.
export const historyCovered: (db: Db, slot: string) => boolean = () => false;

// No supported observer covers a Worker running without the outer sandbox yet.
export const observesUnsandboxed = (): boolean => false;
