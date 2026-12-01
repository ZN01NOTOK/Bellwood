import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { utf8Bytes } from "../shared/domain.ts";
import { PM_MEMORY_CORE_BUDGET_BYTES, PM_MEMORY_PROJECT_TTL_DAYS } from "../shared/limits.ts";
import { MessageList } from "./components/MessageList.tsx";
import type { AgentIdentity } from "./components/Messages.tsx";
import { personaBudgetHint } from "./pm-persona.ts";
import { makeMessage, makeSystemMessage } from "./test-utils.ts";
import { defaultLookOf } from "../shared/slimes.ts";

const NOW = Date.parse("2026-12-01T12:00:00Z");
const DAY_MS = 24 * 60 * 60 * 1000;
const day = (offsetDays: number) => new Date(NOW + offsetDays * DAY_MS).toISOString().slice(0, 10);
const BUDGET_KB = PM_MEMORY_CORE_BUDGET_BYTES / 1024;
const rules = (count: number) => Array.from({ length: count }, (_, i) => `- [feedback] rule ${i} ${"r".repeat(400)}`).join("\n");

describe("story 1: persona budget hint", () => {
  it("shows the loaded size against the budget", () => {
    const text = rules(15);
    const kb = (utf8Bytes(text) / 1024).toFixed(1);
    expect(personaBudgetHint(text, NOW)).toBe(`Loaded at session start: ${kb} of ${BUDGET_KB} KB`);
  });

  it("says only the budget loads when the user typed past it", () => {
    const text = rules(30);
    const hint = personaBudgetHint(text, NOW);
    expect(hint).toContain(`Only the first ${BUDGET_KB} KB load at session start`);
    expect(hint).toContain(`${(utf8Bytes(text) / 1024).toFixed(1)} KB written`);
  });

  it("story 2: counts expired dated notes, singular and plural, without middle dots", () => {
    const old = `- [project ${day(-PM_MEMORY_PROJECT_TTL_DAYS - 1)}] shipped`;
    const one = personaBudgetHint(`- [user] Co-maintainer.\n${old}`, NOW);
    expect(one).toContain("1 dated note expired and is not loaded");
    const two = personaBudgetHint(`${old}\n- [project ${day(-40)}] reviewed`, NOW);
    expect(two).toContain("2 dated notes expired and are not loaded");
    expect(`${one}${two}`).not.toContain("·");
  });
});

describe("story 3: Memory review row in chat", () => {
  it("labels a memory wakeup Memory, not Task graph", () => {
    const pm: AgentIdentity = { name: "小林", look: defaultLookOf(1) };
    const notice = makeSystemMessage({
      id: 1, status: "replied", text: "【记忆该整理了】\n常驻记忆 8.4 / 10 KB",
      event: { event: "pm.wakeup", source: "memory", ref: "review:f1:1" },
    });
    render(
      <MessageList
        messages={[notice, makeMessage({ id: 2, text: "Done." })]}
        pending={[]}
        agentOf={() => pm}
        hasMore={false}
        older={undefined}
        onLoadOlder={() => {}}
        onRetry={() => {}}
        actions={{ retry: {}, onOpenWorker: () => {}, onRetryMessage: () => {}, onRevertPersona: () => Promise.resolve() }}
        status={null}
        statusAgent={pm}
      />,
    );
    const trigger = screen.getByRole("button", { name: "记忆该整理了" });
    expect(trigger).toHaveTextContent("Memory");
    expect(trigger).not.toHaveTextContent("Task graph");
  });
});
