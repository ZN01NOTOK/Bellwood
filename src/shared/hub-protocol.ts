import type { HubCommand } from "./hub.ts";

export function hubPath(command: HubCommand): string {
  return `/v1/${command}`;
}

export const HUB_EXIT = { ok: 0, rejected: 1, usage: 2, unreachable: 3, internal: 4 } as const;
