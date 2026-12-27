import { expect, it } from "vitest";
import { makeMessage } from "../../../test-utils.ts";
import { stepLineOf } from "./steps.ts";

it("labels projected calls without presenting a denied write as successful", () => {
  const message = makeMessage({ id: 1, kind: "tool", sender: "agent", text: "Write: /tmp/file", meta: { name: "Write" } });
  expect(stepLineOf(message).text).toBe("Wrote file");
  for (const path of ["/tmp/file", "/work/file"]) {
    expect(stepLineOf({ ...message, text: `Write: ${path}`, meta: { name: "Write", fromCode: true } }).text).toBe(`Call from code: Write: ${path}`);
  }
});

it("keeps distinct command summaries and command formatting for calls from code", () => {
  for (const command of ["git status", "git diff"]) {
    const message = makeMessage({ id: 1, kind: "tool", sender: "agent", text: `Bash: ${command}`, meta: { name: "Bash", fromCode: true } });
    expect(stepLineOf(message)).toEqual({ text: `Call from code: Bash: ${command}`, code: true });
  }
});
