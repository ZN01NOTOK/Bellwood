import { appendFileSync } from "node:fs";
import { join } from "node:path";

export default class ClockReporter {
  onTestCaseResult(test) {
    const { state, errors } = test.result();
    const info = test.diagnostic();
    const type = errors?.[0]?.name;
    const category = ["AssertionError", "Error", "TypeError", "TimeoutError"].includes(type) ? type : "Other";
    const target = test.name.startsWith("resumes a real CLI session") ? "resume"
      : test.name.startsWith("Suite B-3:") && test.name.endsWith("(deepseek)") ? "worktree" : "case";
    if (!/^-?[0-9_]+$/.test(test.id)) throw new Error("Unexpected test id");
    const row = [test.id, target, state, Math.round(info?.startTime ?? 0),
      Math.round(info?.duration ?? 0), state === "failed" ? category : "None"];
    appendFileSync(join(process.env.BW_CLOCK, "cases"), row.join(" ") + "\n");
  }
}
