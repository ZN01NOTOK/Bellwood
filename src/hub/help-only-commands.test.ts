import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { parseSync } from "oxc-parser";
import { describe, expect, it } from "vitest";
import { AGENT_SEAT_KINDS } from "../shared/agent-seat.ts";
import { renderHubManual } from "../shared/hub-manual.ts";
import { HUB_COMMANDS, HUB_HELP_ONLY_COMMANDS, type HubHelpOnlyCommand } from "../shared/hub.ts";
import { HUB_COMMAND } from "../shared/names.ts";
import { parseCommand } from "./parse.ts";
import { HUB_COMMAND_SPECS, HUB_USAGE } from "./usage.ts";

const SRC_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

type AstNode = { type: string; [key: string]: unknown };
const isAstNode = (value: unknown): value is AstNode => typeof value === "object" && value !== null && typeof (value as AstNode).type === "string";

function helpOnlyReferencesIn(file: string, source: string): Set<string> {
  const { program, errors } = parseSync(file, source);
  if (errors.length > 0) throw new Error(`${file}: ${errors[0]!.message}`);
  const refs = new Set<string>();
  const visit = (value: unknown): void => {
    if (Array.isArray(value)) return value.forEach(visit);
    if (!isAstNode(value)) return;
    if (value.type === "MemberExpression") {
      const obj = value.object as AstNode | undefined;
      const prop = value.property as AstNode | undefined;
      if (obj?.type === "Identifier" && obj.name === "HUB_HELP_ONLY_COMMANDS" && prop !== undefined) {
        if (!value.computed && prop.type === "Identifier" && typeof prop.name === "string") refs.add(prop.name);
        if (value.computed && prop.type === "Literal" && typeof prop.value === "string") refs.add(prop.value);
      }
    }
    for (const [key, child] of Object.entries(value)) if (key !== "parent") visit(child);
  };
  visit(program);
  return refs;
}

function referencedHelpOnlyCommands(): Set<string> {
  const refs = new Set<string>();
  for (const entry of readdirSync(SRC_ROOT, { withFileTypes: true, recursive: true })) {
    if (!entry.isFile()) continue;
    const full = join(entry.parentPath, entry.name);
    const rel = relative(SRC_ROOT, full).split("\\").join("/");
    if (!rel.endsWith(".ts") || rel.endsWith(".test.ts")) continue;
    if (rel === "shared/hub.ts" || rel === "hub/registry.ts") continue;
    const source = readFileSync(full, "utf8");
    if (!source.includes("HUB_HELP_ONLY_COMMANDS")) continue;
    for (const key of helpOnlyReferencesIn(rel, source)) refs.add(key);
  }
  return refs;
}

describe("help-only hub commands (prompt cache safety + discoverability)", () => {
  const helpOnlyCommands = Object.keys(HUB_HELP_ONLY_COMMANDS) as HubHelpOnlyCommand[];

  it("regression: none of HUB_HELP_ONLY_COMMANDS appears in any seat's hub manual", () => {
    const manuals = AGENT_SEAT_KINDS.map((seat) => renderHubManual(seat, "claude")).join("\n");
    expect(helpOnlyCommands.length).toBeGreaterThan(0);
    for (const command of helpOnlyCommands) {
      expect(HUB_COMMANDS).toContain(command);
      expect(manuals, command).not.toContain(`${HUB_COMMAND} ${command.replace(".", " ")}`);
    }
  });

  it("every command in HUB_HELP_ONLY_COMMANDS has an entry in HUB_COMMAND_SPECS and HUB_USAGE", () => {
    const specCommands = new Set(HUB_COMMAND_SPECS.map((s) => s.command));
    for (const command of helpOnlyCommands) {
      expect(specCommands.has(command), `missing HUB_COMMAND_SPECS entry for ${command}`).toBe(true);
      expect(HUB_USAGE, `missing HUB_USAGE text for ${command}`).toContain(`${HUB_COMMAND} ${command.replace(".", " ")}`);
    }
  });

  it("every command in HUB_HELP_ONLY_COMMANDS has its hint referenced by a production producer (ignoring comments and strings)", () => {
    const refs = referencedHelpOnlyCommands();
    const unreferenced = helpOnlyCommands.filter((command) => !refs.has(command));
    expect(unreferenced).toEqual([]);

    const fakeSource = `
      // HUB_HELP_ONLY_COMMANDS["watch.list"]
      const note = 'HUB_HELP_ONLY_COMMANDS.caps';
      const real = HUB_HELP_ONLY_COMMANDS["ask.show"];
    `;
    expect([...helpOnlyReferencesIn("fixture.ts", fakeSource)]).toEqual(["ask.show"]);
  });

  it("CLI parses ask list, ask show, and schedule show", () => {
    expect(parseCommand(["ask", "list"], {}, "/tmp")).toEqual({
      command: "ask.list",
      body: {},
      textSource: null,
    });
    expect(parseCommand(["ask", "show", "222"], {}, "/tmp")).toEqual({
      command: "ask.show",
      body: { itemId: 222 },
      textSource: null,
    });
    expect(parseCommand(["ask", "show", "--message", "99"], {}, "/tmp")).toEqual({
      command: "ask.show",
      body: { messageId: 99 },
      textSource: null,
    });
    expect(parseCommand(["schedule", "show", "6"], {}, "/tmp")).toEqual({
      command: "schedule.show",
      body: { scheduleId: 6 },
      textSource: null,
    });
  });
});
