import type { AgentVendor } from "./vendors.ts";

export type FallbackChoice = AgentVendor | "off";
export type PmFallbackChoice = FallbackChoice | "default";

export const TURN_CONTINUED_NOTICE = "Continued previous turn";
