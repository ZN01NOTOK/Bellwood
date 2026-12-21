import assert from "node:assert/strict";

assert.match(process.env.HOME ?? "", /^\/tmp\/release\.\w+(\/ah-e2e-\w+\/user-home)?$/);
const { WORK_CAPABILITIES } = await import("../src/shared/task-groups.ts");
Object.assign(WORK_CAPABILITIES, { resourceClaims: true });
