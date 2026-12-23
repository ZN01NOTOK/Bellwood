import { parseMemoryOwnerKey, type PmId, type ProjectId, type ConversationId } from "../shared/index.ts";
import { LOCAL_DEVICE } from "./devices.ts";
import { cardTarget, readDevice, type CardOwner, type ReadTarget } from "./read-scope.ts";

type Key = readonly unknown[];

export interface ReadFamily {
  readonly target: (key: Key, variables?: unknown) => ReadTarget;
  /** Keys, tokens and passwords leave memory as soon as nothing on screen shows them. */
  readonly secret?: true;
  /** What was typed and could not be sent belongs to the user, so it stays when only a part of the rest is gone. */
  readonly keepsUnsent?: true;
}

const deviceAt = (key: Key, index: number) => readDevice(key[index] as string | null | undefined);
const ofDevice: ReadFamily = { target: (key) => ({ device: deviceAt(key, 1) }) };
const ofMixedDevice: ReadFamily = { target: (key) => ({ device: deviceAt(key, 1), mixed: true }) };
const ofPm: ReadFamily = { target: (key) => ({ device: deviceAt(key, 1), pmId: key[2] as PmId | null }) };
const ofProject: ReadFamily = { target: (key) => ({ device: deviceAt(key, 1), projectId: key[2] as ProjectId }) };
const ofBrowser: ReadFamily = { target: () => ({ device: null }) };
const ofComposer: ReadFamily = { target: () => ({ device: null, unattributed: true }) };

function memoryTarget(key: Key): ReadTarget {
  const device = deviceAt(key, 1);
  const owner = parseMemoryOwnerKey(String(key[2]));
  return owner?.kind === "pm" ? { device, pmId: owner.pmId } : { device, mixed: true };
}

function capabilitiesTarget(key: Key): ReadTarget {
  const device = deviceAt(key, 1);
  const pm = /^pm:(\d+)$/.exec(String(key[2]));
  if (pm) return { device, pmId: Number(pm[1]) };
  return key[2] === "customized" ? { device, mixed: true } : { device };
}

const ofRouterHost: ReadFamily = {
  target: (_key, variables) => ({ device: (variables as { hostKey?: string } | undefined)?.hostKey ?? LOCAL_DEVICE, mixed: true }),
};

/** Whose content each query and mutation holds, by the first part of its key. */
export const READ_FAMILIES = {
  account: ofBrowser,
  "ask-history": { target: (key) => ({ device: deviceAt(key, 1), conversationId: key[2] as ConversationId, pmId: key[3] as PmId | null }) },
  "browser-sessions": ofBrowser,
  capabilities: { target: capabilitiesTarget },
  "card-answer": { target: (key) => cardTarget(deviceAt(key, 1), key[2] as CardOwner) },
  "completed-work": ofPm,
  "composer-commands": ofComposer,
  "composer-files": ofComposer,
  "composer-files-search": ofComposer,
  "feishu-status": { target: (key) => ({ device: deviceAt(key, 1), mixed: true, account: true }) },
  "memory-env": { target: memoryTarget, secret: true },
  "memory-file": { target: memoryTarget },
  "memory-tree": { target: memoryTarget },
  models: ofDevice,
  persona: ofPm,
  "project-command": ofProject,
  "project-files": ofPm,
  "project-terminal": ofPm,
  providers: ofDevice,
  quota: ofDevice,
  resources: ofMixedDevice,
  "router-command": { ...ofRouterHost, keepsUnsent: true },
  "router-command-retry": ofRouterHost,
  "router-forward-reply": ofMixedDevice,
  "router-stream": { target: (key) => ({ device: deviceAt(key, 2), mixed: true }) },
  update: ofBrowser,
  "vendor-sync": { target: (key) => ({ device: deviceAt(key, 2) }) },
  "waiting-detail": { target: (key) => ({ device: deviceAt(key, 1), pmId: key[2] as PmId, conversationId: key[3] as ConversationId }) },
  work: ofPm,
  "worker-role": ofProject,
  "worker-roles": ofProject,
} as const satisfies Record<string, ReadFamily>;

export function readFamilyOf(key: Key): ReadFamily | null {
  const name = key[0];
  return typeof name === "string" && Object.hasOwn(READ_FAMILIES, name) ? READ_FAMILIES[name as keyof typeof READ_FAMILIES] : null;
}
