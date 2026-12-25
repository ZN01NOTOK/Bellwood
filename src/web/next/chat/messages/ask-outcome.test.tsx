import { render } from "@testing-library/react";
import { expect, it } from "vitest";
import { formatTime } from "../../../format.ts";
import { makeMessage } from "../../../test-utils.ts";
import { AskOutcome } from "./Said.tsx";

const app = { approvalId: 1, workerId: 3, appId: "com.apple.Safari", appName: "Safari", riskLevel: "low" };
const UNTIL = Date.now() + 600_000;

it.each<[string, object, string]>([
  ["what the reader chose", { answered: true, chosenOption: "Yes", answerNote: "On Friday" }, "Yes\nOn Friday"],
  ["a question that was closed", { answered: true, closed: true }, "Question closed"],
  ["nothing while a question waits", {}, ""],
  ["a permission that was given", { answered: true, chosenOption: "Allowed for this run", appApprovalRef: app }, "Allowed for this run"],
  ["how long a permission waits", { appApprovalRef: { ...app, expiresAt: UNTIL } }, `Waits until ${formatTime(UNTIL)}`],
  ["a permission that ran out", { answered: true, chosenOption: "Expired", appApprovalRef: app }, "Expired"],
  ["a permission that went with its Worker", { answered: true, closed: true, sandboxApprovalRef: { approvalId: 1, workerId: 3 } }, "Request closed"],
])("shows %s", (_, meta, text) => {
  const { container } = render(<AskOutcome message={makeMessage({ id: 1, meta: { needsUser: true, ...meta } })} />);
  expect(container.textContent).toBe(text);
  expect(container.querySelector("button")).toBeNull();
  const isOwn = container.querySelector(".t-own") !== null;
  expect(isOwn).toBe(text.startsWith("Yes") || text.startsWith("Allowed"));
});
