import { PRESENCE_STALE_MS, type ConversationId, type DeviceId, type PresenceMessage } from "../../shared/index.ts";

export interface PresenceBoard {
  report(key: object, message: PresenceMessage): void;
  remove(key: object): void;
  foreground(): boolean;
  viewing(device: DeviceId | null): ConversationId[];
}

export function createPresenceBoard(): PresenceBoard {
  const reports = new Map<object, { message: PresenceMessage; at: number }>();
  const fresh = () => {
    const now = Date.now();
    return [...reports.values()].filter((r) => r.message.visible && now - r.at <= PRESENCE_STALE_MS).map((r) => r.message);
  };
  return {
    report: (key, message) => void reports.set(key, { message, at: Date.now() }),
    remove: (key) => void reports.delete(key),
    foreground: () => fresh().length > 0,
    viewing: (device) => fresh().flatMap((m) => (m.deviceId === device && m.conversationId !== null ? [m.conversationId] : [])),
  };
}
