import type { AgentVendor } from "./vendors.ts";

export type FallbackChoice = AgentVendor | "off";
export type PmFallbackChoice = FallbackChoice | "default";

export const TURN_CONTINUED_NOTICE = "Continued previous turn";

export function effectiveFallback(pm: PmFallbackChoice | undefined, global: FallbackChoice | undefined): AgentVendor | null {
  const choice = pm === undefined || pm === "default" ? global ?? "off" : pm;
  return choice === "off" ? null : choice;
}
