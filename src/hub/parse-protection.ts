import { randomUUID } from "node:crypto";
import { idOf, type Options } from "./args.ts";

export const startProtectionFlags = [
  "history", "blind", "review-branch", "expect-commit", "review-local", "review-remote", "review-pr", "takeover", "workspace-revision", "slot",
] as const;

export function protectionFields(v: Options): Record<string, unknown> & { requestId?: string } {
  if (!startProtectionFlags.some(flag => v[flag] !== undefined)) return {};
  const fields: Record<string, unknown> & { requestId: string } = { requestId: v["request-id"] ?? randomUUID() };
  if (v.history !== undefined) fields.history = typeof v.history === "string" ? v.history.split(",") : [];
  if (v.blind) fields.blind = true;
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
