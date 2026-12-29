import { describe, expect, it } from "vitest";
import { renderScopedHelp, resolveHelpTarget } from "../hub/registry.ts";
import { ORCHESTRATION_SECTIONS } from "./orchestration-skill.ts";
import { AGENT_SEAT_KINDS, type AgentSeatKind } from "./agent-seat.ts";
import { HUB_COMMANDS, HUB_HELP_ONLY_COMMANDS, hubCommandAllowed, type HubCommand } from "./hub.ts";
import { HUB_MANUAL, hubManualFor, renderHubManual, type HubCapability } from "./hub-manual.ts";
import { HUB_COMMAND } from "./names.ts";
import { taskGraphSkillBody } from "./task-graph-skill.ts";
import { AGENT_VENDORS } from "./vendors.ts";

const SEATS: readonly AgentSeatKind[] = AGENT_SEAT_KINDS;
const READ_ONLY_COMMAND = /\.(list|show|log)$|^(status|models|caps|search)$/;

function seatMayCall(seat: AgentSeatKind, command: HubCommand): boolean {
  if (seat === "pm") return hubCommandAllowed("pm", command);
  return hubCommandAllowed("worker", command, seat === "side_chat" ? "side_chat" : "task");
}

function commandGroup(command: HubCommand): string {
  return command.split(".")[0]!;
}

function commandAction(command: HubCommand): string | null {
  const dot = command.indexOf(".");
  return dot === -1 ? null : command.slice(dot + 1);
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function usageNamesCommand(usage: string, capability: HubCapability, command: HubCommand): { hasGroup: boolean; hasAction: boolean } {
  const group = commandGroup(command);
  const groupPrefix = `${HUB_COMMAND} ${group}`;
  if (usage.includes(`\`${HUB_COMMAND} help ${group}\``)) {
    const page = resolveHelpTarget(["help", group]);
    const cli = command.replace(".", " ");
    if (page?.kind === "graph-manual") {
      return { hasGroup: true, hasAction: taskGraphSkillBody().includes(`${HUB_COMMAND} ${cli}`) };
    }
    if (page?.kind === "entries") {
      const entry = page.entries.find((item) => item.cli === cli);
      return { hasGroup: true, hasAction: !!entry && renderScopedHelp([entry]).includes(`${HUB_COMMAND} ${cli}`) };
    }
  }
  if (!usage.includes(groupPrefix)) return { hasGroup: false, hasAction: false };
  const action = commandAction(command);
  if (action === null) return { hasGroup: true, hasAction: true };

  const groups = new Set(capability.commands.map(commandGroup));
  const actionPattern = new RegExp(`(?<![a-z0-9-])${escapeRegExp(action)}(?![a-z0-9-])`);
  if (groups.size === 1) return { hasGroup: true, hasAction: actionPattern.test(usage) };

  const groupSpan = new RegExp(`\`${escapeRegExp(groupPrefix)}\\b[^\`]*\``, "g");
  const spans = [...usage.matchAll(groupSpan)].map((m) => m[0]);
  return { hasGroup: true, hasAction: spans.some((span) => actionPattern.test(span)) };
}

function auditHubManual(manual: readonly HubCapability[], helpOnlyCommands: ReadonlySet<HubCommand>): string[] {
  const issues: string[] = [];

  for (const seat of SEATS) {
    const caps = manual.filter((capability) => capability.seats.includes(seat));
    const seen = new Set<HubCommand>();
    for (const capability of caps) {
      for (const command of capability.commands) {
        if (seen.has(command)) issues.push(`duplicate:${seat}:${command}`);
        seen.add(command);
      }
    }

    const expected = HUB_COMMANDS.filter((command) => seatMayCall(seat, command) && !helpOnlyCommands.has(command));
    const expectedSet = new Set(expected);
    for (const command of expected) {
      if (!seen.has(command)) issues.push(`missing:${seat}:${command}`);
    }
    for (const command of seen) {
      if (!expectedSet.has(command)) issues.push(`unexpected:${seat}:${command}`);
    }

    const listedGroups = new Set([...seen].map(commandGroup));
    const mutatingGroups = new Set(
      HUB_COMMANDS.filter((command) => seatMayCall(seat, command) && !READ_ONLY_COMMAND.test(command)).map(commandGroup),
    );
    for (const group of mutatingGroups) {
      if (!listedGroups.has(group)) issues.push(`hidden-group:${seat}:${group}`);
    }
  }

  for (const capability of manual) {
    for (const command of capability.commands) {
      if (helpOnlyCommands.has(command)) issues.push(`help-only:${capability.id}:${command}`);
    }
    if (capability.what.trim() === "") issues.push(`empty-what:${capability.id}`);
    if (capability.when.trim() === "") issues.push(`empty-when:${capability.id}`);

    for (const vendor of AGENT_VENDORS) {
      const usage = capability.usage(vendor);
      for (const command of capability.commands) {
        const { hasGroup, hasAction } = usageNamesCommand(usage, capability, command);
        if (!hasGroup) issues.push(`missing-group-usage:${capability.id}:${vendor}:${command}`);
        else if (!hasAction) issues.push(`missing-action-usage:${capability.id}:${vendor}:${command}`);
      }
    }

    if (capability.commands.some((command) => !READ_ONLY_COMMAND.test(command)) && !capability.visible?.trim()) {
      issues.push(`missing-visible:${capability.id}`);
    }
  }

  return issues.sort();
}

const HELP_ONLY_SET = new Set<HubCommand>(Object.keys(HUB_HELP_ONLY_COMMANDS) as HubCommand[]);

describe("HUB_MANUAL completeness", () => {
  it.each(SEATS)("%s: the manual lists exactly the commands the seat may call, minus help-only commands", (seat) => {
    const expected = HUB_COMMANDS.filter((command) => seatMayCall(seat, command) && !HELP_ONLY_SET.has(command));
    const listed = hubManualFor(seat).flatMap((capability) => capability.commands);
    expect(new Set(listed).size).toBe(listed.length);
    expect([...listed].sort()).toEqual([...expected].sort());
  });

  it("passes all completeness, exemption-boundary, usage, and visibility invariants", () => {
    expect(auditHubManual(HUB_MANUAL, HELP_ONLY_SET)).toEqual([]);
  });

  it("negative controls: catches missing commands, whole hidden mutating groups, duplicates, help-only leaks, and missing action usage", () => {
    const dropCommand = (target: HubCommand, seat: AgentSeatKind): HubCapability[] =>
      HUB_MANUAL.map((cap) =>
        cap.seats.includes(seat) ? { ...cap, commands: cap.commands.filter((c) => c !== target) } : cap,
      );

    expect(auditHubManual(dropCommand("memory.set", "pm"), HELP_ONLY_SET)).toContain("missing:pm:memory.set");
    expect(auditHubManual(dropCommand("trigger.list", "side_chat"), HELP_ONLY_SET)).toContain("missing:side_chat:trigger.list");
    expect(auditHubManual(dropCommand("checklist", "worker"), HELP_ONLY_SET)).toContain("missing:worker:checklist");
    expect(auditHubManual(dropCommand("status", "worker_readonly"), HELP_ONLY_SET)).toContain("missing:worker_readonly:status");

    const triggerCommands = HUB_COMMANDS.filter((c) => commandGroup(c) === "trigger");
    const hideTriggerGroup = HUB_MANUAL.filter((cap) => cap.id !== "trigger").map((cap) =>
      cap.id === "progress" ? { ...cap, commands: cap.commands.filter((c) => commandGroup(c) !== "trigger") } : cap,
    );
    const hiddenHelpOnly = new Set<HubCommand>([...HELP_ONLY_SET, ...triggerCommands]);
    expect(auditHubManual(hideTriggerGroup, hiddenHelpOnly)).toContain("hidden-group:pm:trigger");

    const duplicateStatus = HUB_MANUAL.map((cap) =>
      cap.id === "models" ? { ...cap, commands: [...cap.commands, "status" as const] } : cap,
    );
    expect(auditHubManual(duplicateStatus, HELP_ONLY_SET)).toContain("duplicate:pm:status");

    const leakHelpOnly = HUB_MANUAL.map((cap) =>
      cap.id === "ask" ? { ...cap, commands: [...cap.commands, "ask.list" as const] } : cap,
    );
    expect(auditHubManual(leakHelpOnly, HELP_ONLY_SET)).toContain("help-only:ask:ask.list");

    const omitActionInUsage = HUB_MANUAL.map((cap) =>
      cap.id === "trigger"
        ? { ...cap, usage: (vendor: (typeof AGENT_VENDORS)[number]) => (vendor === "codex" ? `\`${HUB_COMMAND} trigger add|list|pause|resume\`` : cap.usage(vendor)) }
        : cap,
    );
    expect(auditHubManual(omitActionInUsage, HELP_ONLY_SET)).toContain("missing-action-usage:trigger:codex:trigger.remove");
    for (const target of ["worker", "unknown"]) {
      const wrongPage = HUB_MANUAL.map((cap) => cap.id === "role"
        ? { ...cap, usage: () => `\`${HUB_COMMAND} help ${target}\`` }
        : cap);
      expect(auditHubManual(wrongPage, HELP_ONLY_SET)).toContain("missing-group-usage:role:codex:role.set");
    }
  });

  it("the rendered manual is byte-stable and only the graph entry depends on the vendor's skill support", () => {
    for (const seat of SEATS) {
      for (const vendor of AGENT_VENDORS) expect(renderHubManual(seat, vendor)).toBe(renderHubManual(seat, vendor));
    }
    const differing = new Set(AGENT_VENDORS.map((vendor) => renderHubManual("pm", vendor).replace(/\*\*任务图\*\*：[^\n]*/u, "")));
    expect(differing.size).toBe(1);
  });

  it("requires PMs to use hub ask instead of only asking in text across every vendor", () => {
    const rule = `必须用 \`${HUB_COMMAND} ask\` 挂卡，不要只在文字里问。`;
    const ask = hubManualFor("pm").find((cap) => cap.id === "ask");
    expect(ask?.when).toContain(rule);
    for (const vendor of AGENT_VENDORS) {
      expect(renderHubManual("pm", vendor), vendor).toContain(rule);
    }
  });

  it("documents memory tags, caps and startup filenames in the linked section and keeps role selection in the manual", () => {
    const pmManual = renderHubManual("pm", "claude");
    expect(pmManual).toContain("memory.md");
    const memory = ORCHESTRATION_SECTIONS["memory.md"];
    expect(memory).toContain("8 KB");
    expect(memory).toContain("400 B");
    expect(memory).toContain("常驻正文可为空");
    expect(memory).toContain("更新原条目");
    expect(memory).toContain("`- [rule]`");
    expect(memory).toContain("`- [index]`");
    expect(memory).toContain("`- [until YYYY-MM-DD]`");
    expect(memory).not.toContain("1 文件 1 条目");
    expect(pmManual).not.toContain("1 文件 1 条目");
    expect(memory).toContain("启动时列文件名");
    expect(memory).toContain("与角色共用的参考文件放 `shared/`，角色里用 `shared:<文件>` 引用");
    expect(pmManual).toContain("有匹配角色时派活传 `--role <名>` 或步骤写 `role`");
    expect(pmManual).not.toContain("上限：");
    expect(pmManual).not.toContain("\u00b7");
    expect(pmManual).not.toContain("\u2014");
  });
});
