import type { AgentStep } from "../../shared/domain.ts";
import { pickStepInput, STEP_INPUT_KEYS, toolAction, toolActivityMode } from "../../shared/step-labels.ts";
import { containsTriggerCheck } from "./redact.ts";

const MAX_SUMMARY_CHARS = 200;
const KEY_ARGS = [
  "command",
  "CommandLine",
  "file_path",
  "notebook_path",
  "AbsolutePath",
  "TargetFile",
  "Path",
  "pattern",
  "url",
  "query",
  "path",
  "SearchPath",
  "skill",
  "description",
  "prompt",
];

export function oneLine(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

const HISTORY_FIELDS = [...new Set([...KEY_ARGS, ...STEP_INPUT_KEYS, "cmd"])];

function hasCheckInput(input: unknown): boolean {
  if (typeof input === "string") return containsTriggerCheck(input);
  if (input === null || typeof input !== "object") return false;
  return HISTORY_FIELDS.some(key => {
    const value: unknown = Object.getOwnPropertyDescriptor(input, key)?.value;
    return typeof value === "string" && containsTriggerCheck(value);
  });
}

export function toolForHistory<T extends { name: string; input?: unknown }>(tool: T): T {
  if (!containsTriggerCheck(tool.name) && !hasCheckInput(tool.input)) return tool;
  return { ...tool, name: toolAction(tool.name) === undefined ? "shell" : tool.name, input: {} };
}

export function displayInput(vendor: string, input: unknown) {
  if (!toolActivityMode(vendor) || !input || typeof input !== "object" || Array.isArray(input)) return input;
  if (!("description" in input || "prompt" in input)) return input;
  const { description: _description, prompt: _prompt, ...rest } = input as Record<string, unknown>;
  return rest;
}

export function summarizeToolCall(rawName: string, rawInput: unknown): string {
  const { name, input } = toolForHistory({ name: rawName, input: rawInput });
  let summary = oneLine(name);
  if (input !== null && typeof input === "object") {
    const args = input as Record<string, unknown>;
    for (const key of KEY_ARGS) {
      const value = args[key];
      if (typeof value === "string" && oneLine(value) !== "") {
        summary = `${summary}: ${oneLine(value)}`;
        break;
      }
    }
  }
  const chars = [...summary];
  return chars.length > MAX_SUMMARY_CHARS ? `${chars.slice(0, MAX_SUMMARY_CHARS - 1).join("")}…` : summary;
}

export function stepOfTool(name: string, input: unknown): Extract<AgentStep, { type: "tool_use" }> {
  return { type: "tool_use", name, input: pickStepInput(input) };
}
