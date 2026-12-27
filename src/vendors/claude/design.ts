import spec from "./spec.ts";

export const DESIGN = { vendor: spec.id, cli: spec.label, name: "Claude Design", command: "/design" } as const;

export function designTerminal(program: string, env: Record<string, string>) {
  // Keep the slash command inside one option so older CLIs cannot treat it as a positional prompt.
  return {
    program, args: [`--prefill=${DESIGN.command} `],
    env: { ...env, CLAUDE_CODE_ARTIFACT_AUTO_OPEN: "0" },
  };
}
