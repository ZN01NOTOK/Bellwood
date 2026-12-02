import { describe, expect, it } from "vitest";
import type { AgentSeatKind } from "./agent-seat.ts";
import { HUB_COMMANDS, HUB_HELP_ONLY_COMMANDS, hubCommandAllowed, type HubCommand } from "./hub.ts";
import { HUB_MANUAL, hubManualFor, renderHubManual } from "./hub-manual.ts";
import { HUB_COMMAND } from "./names.ts";
import { AGENT_VENDORS } from "./vendors.ts";

const SEATS: readonly AgentSeatKind[] = ["pm", "side_chat", "worker"];

function seatMayCall(seat: AgentSeatKind, command: HubCommand): boolean {
  if (seat === "pm") return hubCommandAllowed("pm", command);
  return hubCommandAllowed("worker", command, seat === "side_chat" ? "side_chat" : "task");
}

const helpOnly = (command: HubCommand) => Object.hasOwn(HUB_HELP_ONLY_COMMANDS, command);

describe("HUB_MANUAL completeness", () => {
  it.each(SEATS)("%s: the manual lists exactly the commands the seat may call, minus help-only commands", (seat) => {
    const expected = HUB_COMMANDS.filter((command) => seatMayCall(seat, command) && !helpOnly(command));
    const listed = new Set(hubManualFor(seat).flatMap((capability) => capability.commands));
    expect([...listed].sort()).toEqual([...expected].sort());
  });

  it("no capability lists a help-only command, so adding one never moves the cached prefix", () => {
    for (const capability of HUB_MANUAL) {
      for (const command of capability.commands) expect(helpOnly(command), `${capability.id}: ${command}`).toBe(false);
    }
  });

  it("every capability states what it does and when to use it, and names each of its command groups in its usage", () => {
    for (const capability of HUB_MANUAL) {
      expect(capability.what.trim(), capability.id).not.toBe("");
      expect(capability.when.trim(), capability.id).not.toBe("");
      const usage = capability.usage("claude");
      for (const command of capability.commands) {
        expect(usage, `${capability.id}: ${command}`).toContain(`${HUB_COMMAND} ${command.split(".")[0]}`);
      }
    }
  });

  it("capabilities that change something say what the user sees", () => {
    const changing = HUB_MANUAL.filter((capability) => capability.commands.some((command) => !/\.(list|show|log|search)$|^(status|models)$/.test(command)));
    for (const capability of changing) expect(capability.visible, capability.id).toBeTruthy();
  });

  it("the rendered manual is byte-stable and only the graph entry depends on the vendor's skill support", () => {
    for (const seat of SEATS) {
      for (const vendor of AGENT_VENDORS) expect(renderHubManual(seat, vendor)).toBe(renderHubManual(seat, vendor));
    }
    const differing = new Set(AGENT_VENDORS.map((vendor) => renderHubManual("pm", vendor).replace(/\*\*任务图\*\*：[^\n]*/u, "")));
    expect(differing.size).toBe(1);
  });
});
