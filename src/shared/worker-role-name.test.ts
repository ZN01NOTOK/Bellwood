import { describe, expect, it } from "vitest";
import { WORKER_ROLE_NAME_MAX_CHARS, WORKER_ROLE_SUMMARY_MAX_CHARS } from "./limits.ts";
import {
  checkWorkerRoleName,
  checkWorkerRoleSummary,
  normalizeWorkerRoleName,
  normalizeWorkerRoleSummary,
  sameWorkerRoleName,
} from "./worker-role-name.ts";

describe("worker role name and summary validation", () => {
  it("accepts clean Chinese, ASCII, hyphen, underscore, and dot role names up to the limit", () => {
    for (const valid of ["审查", "frontend-dev", "qa_bot", "v2.0", "a".repeat(WORKER_ROLE_NAME_MAX_CHARS)]) {
      expect(checkWorkerRoleName(valid), valid).toBeNull();
    }
  });

  it("rejects empty, overlong, whitespace, newline, control, leading-hyphen, path-sep, bracket, paren, colon, comma, and enumeration-comma names", () => {
    expect(checkWorkerRoleName("")).not.toBeNull();
    expect(checkWorkerRoleName("   ")).not.toBeNull();
    expect(checkWorkerRoleName("a".repeat(WORKER_ROLE_NAME_MAX_CHARS + 1))).not.toBeNull();

    for (const bad of [
      "rev(1)",
      "rev)1",
      "审查（1）",
      "审查）",
      "rev[1]",
      "审查【1】",
      "rev{1}",
      "审查｛1｝",
      "审查\n次行",
      "审查\r次行",
      "审查\n",
      "审查\u0000",
      "审查\t员",
      "审查 员",
      "-reviewer",
      "--help",
      "a/b",
      "a\\b",
      "a:b",
      "a：b",
      "a,b",
      "a，b",
      "审查、测试",
    ]) {
      expect(checkWorkerRoleName(bad), JSON.stringify(bad)).not.toBeNull();
    }
  });

  it("normalizes and compares role names using Unicode NFC", () => {
    const nfc = "caf\u00e9";
    const nfd = "cafe\u0301";
    expect(nfc).not.toBe(nfd);
    expect(checkWorkerRoleName(nfd)).toBeNull();
    expect(normalizeWorkerRoleName(nfd)).toBe(nfc);
    expect(sameWorkerRoleName(nfc, nfd)).toBe(true);
    expect(sameWorkerRoleName("审查", "开发")).toBe(false);
  });

  it("validates summaries as single-line, non-empty, paren-free, and within the character cap", () => {
    expect(checkWorkerRoleSummary("只读审查一个分支")).toBeNull();
    expect(checkWorkerRoleSummary("  Review one branch  ")).toBeNull();
    expect(normalizeWorkerRoleSummary("  Review one branch  ")).toBe("Review one branch");
    expect(checkWorkerRoleSummary("测".repeat(WORKER_ROLE_SUMMARY_MAX_CHARS))).toBeNull();

    expect(checkWorkerRoleSummary("")).not.toBeNull();
    expect(checkWorkerRoleSummary("   ")).not.toBeNull();
    expect(checkWorkerRoleSummary("测".repeat(WORKER_ROLE_SUMMARY_MAX_CHARS + 1))).not.toBeNull();
    expect(checkWorkerRoleSummary("line 1\nline 2")).not.toBeNull();
    expect(checkWorkerRoleSummary("line 1\rline 2")).not.toBeNull();
    expect(checkWorkerRoleSummary("bad\u0007bell")).not.toBeNull();
    expect(checkWorkerRoleSummary("审查 (只读)")).not.toBeNull();
    expect(checkWorkerRoleSummary("审查（只读）")).not.toBeNull();
  });
});
