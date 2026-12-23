import { describe, expect, it } from "vitest";
import type { MdNode } from "../../../shared/index.ts";
import { makePersonaChange } from "../../test-utils.ts";
import { AS_WRITTEN, historyDays } from "./history-model.ts";

const at = (year: number, month: number, day: number, hour = 12) => new Date(year, month - 1, day, hour).getTime();

describe("historyDays", () => {
  it("names the days, keeps the order and tells years apart", () => {
    const now = at(2026, 1, 1);
    const times = [at(2026, 1, 1, 9), at(2026, 1, 1, 0), at(2025, 12, 31, 23), at(2025, 12, 30), at(2024, 12, 30)];
    const changes = times.map((createdAt, i) => makePersonaChange({ id: 10 - i, createdAt }));
    expect(historyDays(changes, now).map((day) => [day.label, day.changes.map(({ id }) => id)])).toEqual([
      ["Today", [10, 9]], ["Yesterday", [8]], ["Dec 30, 2025", [7]], ["Dec 30, 2024", [6]],
    ]);
    expect(historyDays(changes, at(2026, 1, 2))[0]!.label).toBe("Yesterday");
    expect(historyDays(changes, at(2026, 2, 1))[0]!.label).toBe("Jan 1");
    expect(historyDays([], now)).toEqual([]);
  });
});

describe("AS_WRITTEN", () => {
  it("keeps the marks, the lines and the spaces at their start", () => {
    const tree: MdNode = { type: "root", children: [] };
    AS_WRITTEN[0]!()(tree, "# Rules\r\n\r\n- [rule] **one**\n  - two ![x](https://example.com/x.png)\n \n\nlast\n");
    expect(tree.children!.map((block) => block.children!.map((node) => (node.type === "break" ? "\n" : node.value)).join(""))).toEqual([
      "# Rules", "- [rule] **one**\n\u00a0\u00a0- two ![x](https://example.com/x.png)", "last\n",
    ]);
  });
});
