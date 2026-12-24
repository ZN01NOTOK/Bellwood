import { LRUCache } from "lru-cache";
import type { ConversationId, PmId } from "../../../shared/index.ts";
import { onReadScopeRemoved, scopeCovers } from "../../data-view.ts";
import type { DeviceKey } from "../../devices.ts";
import { CHAT_PLACES_MAX } from "../../limits.ts";
import type { LogPlace } from "../../useMessageLog.ts";

export interface PlaceOwner {
  readonly device: DeviceKey;
  readonly pmId: PmId | null;
  readonly conversationId: ConversationId;
}

const places = new LRUCache<string, { readonly owner: PlaceOwner; readonly place: LogPlace }>({ max: CHAT_PLACES_MAX });
const open = new Set<{ readonly owner: PlaceOwner; isRemoved: boolean }>();
const keyOf = ({ device, conversationId }: PlaceOwner): string => `${device}\n${conversationId}`;

onReadScopeRemoved((scope) => {
  for (const [key, { owner }] of places.entries()) if (scopeCovers(scope, owner)) places.delete(key);
  for (const visit of open) if (scopeCovers(scope, visit.owner)) visit.isRemoved = true;
});

/** Where the reader left this conversation, or null for the end. */
export const chatPlaceOf = (owner: PlaceOwner): LogPlace | null => places.get(keyOf(owner))?.place ?? null;

/** Starts a visit. Its end keeps the place, unless the conversation stopped being readable meanwhile. */
export function visitChat(owner: PlaceOwner): (place: LogPlace | null) => void {
  const visit = { owner, isRemoved: false };
  open.add(visit);
  return (place) => {
    open.delete(visit);
    if (visit.isRemoved) return;
    if (place === null) places.delete(keyOf(owner));
    else places.set(keyOf(owner), { owner, place });
  };
}
