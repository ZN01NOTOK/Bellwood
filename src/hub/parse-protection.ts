import { randomUUID } from "node:crypto";
import { idOf, startProtectionFlags, type Options } from "./options.ts";

export { startProtectionFlags } from "./options.ts";

export function protectionFields(v: Options): Record<string, unknown> & { requestId?: string } {
  if (!startProtectionFlags.some(flag => v[flag] !== undefined)) return {};
  const fields: Record<string, unknown> & { requestId: string } = { requestId: v["request-id"] ?? randomUUID() };
  if (v.search) fields.search = true;
  if (v.slot !== undefined) fields.slot = v.slot;
  if (v.takeover !== undefined || v["workspace-revision"] !== undefined) {
    fields.takeover = {
      fromWorkerId: idOf(v.takeover, "--takeover", "Worker"),
      workspaceRevision: idOf(v["workspace-revision"], "--workspace-revision", "工作目录版本"),
    };
  }
  if (v["review-branch"] !== undefined || v["expect-commit"] !== undefined || v["review-local"] ||
      v["review-remote"] !== undefined || v["review-pr"] !== undefined) {
    fields.review = {
      branch: v["review-branch"], expectedCommit: v["expect-commit"],
      ...(v["review-local"] ? { scope: "local" } : v["review-remote"] === undefined ? {} : { scope: "remote" }),
      ...(v["review-remote"] === undefined ? {} : { remote: v["review-remote"] }),
      ...(v["review-pr"] === undefined ? {} : { prUrl: v["review-pr"] }),
    };
  }
  return fields;
}
