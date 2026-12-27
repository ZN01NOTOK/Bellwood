import { expect, it } from "vitest";
import { makeMessage } from "../../../test-utils.ts";
import { stepLineOf } from "./steps.ts";

it("labels projected calls without presenting a denied write as successful", () => {
  const message = makeMessage({ id: 1, kind: "tool", sender: "agent", text: "Write: /tmp/file", meta: { name: "Write" } });
  expect(stepLineOf(message).text).toBe("Wrote file");
  expect(stepLineOf({ ...message, meta: { ...message.meta, fromCode: true } }).text).toBe("Call from code: Write");
});
