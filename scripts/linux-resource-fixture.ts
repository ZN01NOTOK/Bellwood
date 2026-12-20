import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { readFileSync } from "node:fs";

assert.match(process.env.HOME ?? "", /^\/tmp\/release\.\w+(\/ah-e2e-\w+\/user-home)?$/);
const readiness = new URL("../src/daemon/ledger/workers/resource-readiness.ts", import.meta.url);
registerHooks({
  load(url, context, next) {
    if (url !== readiness.href) return next(url, context);
    const source = readFileSync(readiness, "utf8");
    const injected = source.replace(/(export const historyCovered: .* = )\(\) => false/, '$1(_, slot) => slot === "lab"');
    assert.notEqual(injected, source);
    return { shortCircuit: true, format: "module-typescript", source: injected };
  },
});
const { WORK_CAPABILITIES } = await import("../src/shared/task-groups.ts");
Object.assign(WORK_CAPABILITIES, { resourceClaims: true });
