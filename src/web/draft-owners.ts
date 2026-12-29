import type { ConversationId, PmId } from "../shared/index.ts";
import { LOCAL_DEVICE, sameFingerprint, type DeviceKey, type DeviceView } from "./devices.ts";
import { readDevice } from "./read-scope.ts";
import { conversationPmOf, listsPm } from "./state-removal.ts";

/** Who a draft was written for, stored with it because every number here is used again. Absent fields were not known. */
export interface DraftOwner {
  readonly pmId?: PmId | null;
  readonly pmCreatedAt?: number;
  readonly conversationCreatedAt?: number;
  readonly fingerprint?: string;
  readonly account?: string;
}

/** Stands in for a target that ended. It matches no project, so nothing is sent until the user removes it or picks another. */
export const ENDED_TARGET = "ended";

export interface DraftOwners {
  of(key: string): DraftOwner;
  /** Whether the key still leads to that owner. undefined: this page cannot tell yet. */
  check(key: string, owner: DraftOwner): boolean | undefined;
}

/** Reads the key of a composer or of an @ target back. The Router's own key belongs to this computer and to no conversation. */
export function draftTargetOf(key: string): { readonly device: DeviceKey; readonly conversationId?: ConversationId } {
  const [, device, id] = /^(?:(.*)[/:])?(\d+)$/.exec(key.replace(/^side-chat:/, "")) ?? [];
  return { device: device === undefined || device === "local" ? LOCAL_DEVICE : readDevice(device), ...(id === undefined ? {} : { conversationId: Number(id) }) };
}

export function storedOwner(raw: unknown): DraftOwner {
  if (typeof raw !== "object" || raw === null) return {};
  const { pmId, pmCreatedAt, conversationCreatedAt, fingerprint, account } = raw as Record<string, unknown>;
  return {
    ...(pmId === null || typeof pmId === "number" ? { pmId } : {}),
    ...(typeof pmCreatedAt === "number" ? { pmCreatedAt } : {}),
    ...(typeof conversationCreatedAt === "number" ? { conversationCreatedAt } : {}),
    ...(typeof fingerprint === "string" ? { fingerprint } : {}),
    ...(typeof account === "string" ? { account } : {}),
  };
}

const differs = <T>(stored: T | undefined, now: T | undefined) => stored !== undefined && now !== undefined && stored !== now;

/** `account` is null when signed out and undefined while it is not known. */
export function draftOwners(devices: readonly DeviceView[], listed: boolean, account: string | null | undefined): DraftOwners {
  const viewOf = (key: DeviceKey) => devices.find((device) => device.key === key);

  const of = (key: string): DraftOwner => {
    const { device, conversationId } = draftTargetOf(key);
    const view = viewOf(device);
    if (view === undefined || conversationId === undefined) return {};
    const pmId = conversationPmOf(view.state, conversationId);
    return storedOwner({
      pmId,
      pmCreatedAt: view.state.pms.find((pm) => pm.id === pmId)?.createdAt,
      conversationCreatedAt: view.state.conversations[conversationId]?.conversation.createdAt,
      ...(device === LOCAL_DEVICE ? {} : { fingerprint: view.info.fingerprint, account }),
    });
  };

  const check = (key: string, owner: DraftOwner): boolean | undefined => {
    const { device, conversationId } = draftTargetOf(key);
    if (conversationId === undefined) return true;
    const view = viewOf(device);
    // The list names every paired computer, also those that are offline.
    if (view === undefined) return listed && device !== LOCAL_DEVICE ? false : undefined;
    if (!sameFingerprint(owner.fingerprint, view.info.fingerprint) || differs<string | null>(owner.account, account)) return false;
    const { state } = view;
    if (state.phase !== "ready") return undefined;
    // A snapshot names every project but not every conversation, so only the project counts while the conversation is unlisted.
    if (owner.pmId != null && !listsPm(state.pms, owner.pmId, owner.pmCreatedAt)) return false;
    if (state.conversations[conversationId]?.conversation.purgedAt !== undefined) return false;
    const now = of(key);
    if (now.pmId === undefined) return undefined;
    if (differs(owner.pmId, now.pmId) || differs(owner.conversationCreatedAt, now.conversationCreatedAt)) return false;
    return owner.account !== undefined && account === undefined ? undefined : true;
  };

  return { of, check };
}
