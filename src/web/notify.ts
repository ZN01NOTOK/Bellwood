import { LRUCache } from "lru-cache";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { PRODUCT_ID, PRODUCT_NAME } from "../shared/names.ts";
import { WAITING_SETTLE_MS, notificationTag, type ConversationId } from "../shared/index.ts";
import { LOCAL_DEVICE, conversationKey, type DeviceKey } from "./devices.ts";
import { NEEDS_YOU, YOUR_TURN } from "./format.ts";
import { stripMarkdown } from "./plainText.ts";
import { hasPushSubscription, pushSupport, subscribePush, unsubscribePush } from "./push.ts";
import { NOTIFIED_CARDS_MAX } from "./limits.ts";
import { listConversations, previewText, waitingConversations, type LastSeen } from "./selectors.ts";
import type { HubState } from "./state.ts";
import { askingConversationsOf, deviceWaitingOf, type StepCard, type WaitingCard } from "./waiting-cards.ts";

function sameSessionActivities(a: HubState["sessions"], b: HubState["sessions"]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const x = a[i]!;
    const y = b[i]!;
    if (
      x !== y &&
      (x.sessionId !== y.sessionId ||
        x.conversationId !== y.conversationId ||
        x.pmId !== y.pmId ||
        x.generation !== y.generation ||
        x.status !== y.status ||
        x.activity !== y.activity)
    ) {
      return false;
    }
  }
  return true;
}

interface WaitingMemoEntry {
  conversations: HubState["conversations"];
  pms: HubState["pms"];
  pending: HubState["pending"];
  sessions: HubState["sessions"];
  seenKey: string;
  list: Array<{ device: DeviceKey; key: string; id: ConversationId }>;
}

export interface NoticedCard {
  key: string;
  /** Only Router can show a card without a chat message. */
  hasMessage: boolean;
}

interface AskNotice {
  text: string;
  card: NoticedCard;
}

const askTextOf = (card: WaitingCard | StepCard, state: HubState | undefined) =>
  state?.conversations[card.conversationId]?.messages.findLast(({ id }) => id === card.askMessageId)?.text ??
  ("text" in card ? card.text : [card.question, card.context].filter(Boolean).join("\n"));

export { WAITING_SETTLE_MS };

export const LAST_SEEN_KEY = `${PRODUCT_ID}:lastSeen`;

export const NOTIFY_ENABLED_KEY = `${PRODUCT_ID}:notifyEnabled`;

export type NotifyPermission = NotificationPermission | "unsupported" | "install";

export interface NotifySettings {
  permission: NotifyPermission;
  enabled: boolean;
  setEnabled: (on: boolean) => Promise<void>;
}

function loadNotifyPref(): boolean | null {
  try {
    const value = localStorage.getItem(NOTIFY_ENABLED_KEY);
    return value === "1" ? true : value === "0" ? false : null;
  } catch {
    return null;
  }
}

function saveNotifyPref(on: boolean): void {
  try {
    localStorage.setItem(NOTIFY_ENABLED_KEY, on ? "1" : "0");
  } catch {
  }
}

function lastSeenKey(device: DeviceKey): string {
  return device === LOCAL_DEVICE ? LAST_SEEN_KEY : `${LAST_SEEN_KEY}:${device}`;
}

function loadLastSeen(device: DeviceKey): LastSeen {
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(lastSeenKey(device)) ?? "{}");
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed) ? (parsed as LastSeen) : {};
  } catch {
    return {};
  }
}

function saveLastSeen(device: DeviceKey, lastSeen: LastSeen): void {
  try {
    localStorage.setItem(lastSeenKey(device), JSON.stringify(lastSeen));
  } catch {
  }
}

function isForeground(): boolean {
  return document.visibilityState === "visible" && document.hasFocus();
}

function useForeground(): boolean {
  const [foreground, setForeground] = useState(isForeground);
  useEffect(() => {
    const update = () => setForeground(isForeground());
    window.addEventListener("focus", update);
    window.addEventListener("blur", update);
    document.addEventListener("visibilitychange", update);
    update();
    return () => {
      window.removeEventListener("focus", update);
      window.removeEventListener("blur", update);
      document.removeEventListener("visibilitychange", update);
    };
  }, []);
  return foreground;
}

function currentPermission(): NotifyPermission {
  if (pushSupport() === "needs-home-screen") return "install";
  return typeof Notification === "undefined" ? "unsupported" : Notification.permission;
}

export interface ReminderDevice {
  key: DeviceKey;
  name: string;
  state: HubState;
}

export interface ConversationRef {
  device: DeviceKey;
  id: ConversationId;
}

export function useDeviceReminders(devices: readonly ReminderDevice[], viewing: ConversationRef | null, onOpen: (ref: ConversationRef, card: NoticedCard | null) => void) {
  const foreground = useForeground();
  const lastSeenRef = useRef<Partial<Record<DeviceKey, LastSeen>>>({});
  const getLastSeen = (device: DeviceKey): LastSeen => {
    let seen = lastSeenRef.current[device];
    if (seen === undefined) {
      seen = loadLastSeen(device);
      lastSeenRef.current[device] = seen;
    }
    return seen;
  };
  const [permission, setPermission] = useState(currentPermission);
  const [notifyPref, setNotifyPref] = useState(loadNotifyPref);
  const [waiting, setWaiting] = useState<ReadonlySet<string>>(new Set());

  const viewingDevice = viewing === null ? null : viewing.device;
  const viewingId = viewing === null ? null : viewing.id;
  const viewingState = devices.find((d) => d.key === viewingDevice)?.state;
  const viewingLastId = viewingId === null ? null : (viewingState?.conversations[viewingId]?.messages.at(-1)?.id ?? null);
  useEffect(() => {
    if (viewingDevice === null || viewingId === null || !foreground) return;
    const next = { ...getLastSeen(viewingDevice), [viewingId]: Date.now() };
    lastSeenRef.current[viewingDevice] = next;
    saveLastSeen(viewingDevice, next);
  }, [viewingDevice, viewingId, foreground, viewingLastId]);

  const ready = devices.filter((d) => d.state.phase === "ready");
  // The local device key is "", so join() would collide; use JSON.
  const readyKey = JSON.stringify(ready.map((d) => d.key));
  const readyKeys = useMemo(() => JSON.parse(readyKey) as DeviceKey[], [readyKey]);
  const waitingCacheRef = useRef(new Map<DeviceKey, WaitingMemoEntry>());
  const candidates = useMemo(
    () =>
      ready.flatMap((d) => {
        const seen = getLastSeen(d.key);
        const isViewing = foreground && d.key === viewingDevice && viewingId !== null;
        const effectiveSeen = isViewing ? { ...seen, [viewingId]: Number.POSITIVE_INFINITY } : seen;
        const seenKey = `${Object.keys(seen).length}:${isViewing ? viewingId : ""}`;
        const prev = waitingCacheRef.current.get(d.key);
        if (
          prev !== undefined &&
          prev.conversations === d.state.conversations &&
          prev.pms === d.state.pms &&
          prev.pending === d.state.pending &&
          prev.seenKey === seenKey &&
          sameSessionActivities(prev.sessions, d.state.sessions)
        ) {
          return prev.list;
        }
        const list = waitingConversations(d.state, effectiveSeen).map((id) => ({ device: d.key, key: conversationKey(d.key, id), id }));
        waitingCacheRef.current.set(d.key, {
          conversations: d.state.conversations,
          pms: d.state.pms,
          pending: d.state.pending,
          sessions: d.state.sessions,
          seenKey,
          list,
        });
        return list;
      }),
    [devices, foreground, viewingDevice, viewingId],
  );
  const candidatesKey = candidates.map((c) => c.key).join(",");

  const notifyEnabled = permission === "granted" && notifyPref !== false;
  const latest = useRef({ devices, viewing, foreground, onOpen, notifyEnabled });
  latest.current = { devices, viewing, foreground, onOpen, notifyEnabled };
  const settled = useRef(new Set<string>());
  const timers = useRef(new Map<string, ReturnType<typeof setTimeout>>());
  const opened = useRef(new Set<DeviceKey>());

  const announce = useCallback((ref: ConversationRef, ask?: AskNotice) => {
    const { devices, viewing, foreground, onOpen, notifyEnabled } = latest.current;
    // Neither the open chat nor a push, which is made from chat messages, tells about a card without one.
    if (ask === undefined || ask.card.hasMessage) {
      if (foreground && viewing !== null && viewing.device === ref.device && viewing.id === ref.id) return;
      // Push already covers background tabs; avoid a duplicate notification.
      if (!foreground && hasPushSubscription()) return;
    }
    if (!notifyEnabled || currentPermission() !== "granted") return;
    const device = devices.find((d) => d.key === ref.device);
    const entry = device && listConversations(device.state).find((e) => e.id === ref.id);
    if (!device || !entry) return;
    const location = devices.length > 1 ? ` (${device.name})` : "";
    const tag = `${ref.device === LOCAL_DEVICE ? "" : `${ref.device}:`}${notificationTag(entry.pm?.id ?? null, ref.id)}`;
    try {
      const notification = new Notification(`${entry.name}${location}: ${ask === undefined ? YOUR_TURN : NEEDS_YOU}`, {
        body: ask === undefined ? previewText(entry) : stripMarkdown(ask.text),
        tag: ask === undefined ? tag : `ask-${tag}`,
      });
      notification.onclick = () => {
        window.focus();
        onOpen(ref, ask?.card ?? null);
        notification.close();
      };
    } catch {
    }
  }, []);

  useEffect(() => {
    const now = new Map(candidates.map((c) => [c.key, c]));
    for (const [key, timer] of timers.current) {
      if (!now.has(key)) {
        clearTimeout(timer);
        timers.current.delete(key);
      }
    }
    for (const key of settled.current) if (!now.has(key)) settled.current.delete(key);
    for (const device of readyKeys) {
      if (opened.current.has(device)) continue;
      opened.current.add(device);
      for (const c of candidates) if (c.device === device) settled.current.add(c.key);
    }
    for (const c of now.values()) {
      if (settled.current.has(c.key) || timers.current.has(c.key)) continue;
      timers.current.set(
        c.key,
        setTimeout(() => {
          timers.current.delete(c.key);
          settled.current.add(c.key);
          setWaiting(new Set(settled.current));
          announce({ device: c.device, id: c.id });
        }, WAITING_SETTLE_MS),
      );
    }
    setWaiting((prev) => (prev.size === settled.current.size && [...prev].every((key) => settled.current.has(key)) ? prev : new Set(settled.current)));
    // candidates is a new array on every state change; depend on its content key instead.
  }, [readyKeys, candidatesKey, announce]);

  const { asks, askingKey, countsKey } = useMemo(() => {
    const all = ready.map((d) => deviceWaitingOf(d.state, d.key));
    return {
      asks: all,
      askingKey: all.flatMap((own) => [...askingConversationsOf(own)]).join(","),
      countsKey: JSON.stringify(all.map(({ device, cards }) => [device, cards.length])),
    };
  }, [devices]);
  const asking = useMemo<ReadonlySet<string>>(() => new Set(askingKey === "" ? [] : askingKey.split(",")), [askingKey]);
  const cardCounts = useMemo<ReadonlyMap<DeviceKey, number>>(() => new Map(JSON.parse(countsKey) as [DeviceKey, number][]), [countsKey]);
  const announced = useRef(new LRUCache<string, true>({ max: NOTIFIED_CARDS_MAX }));
  const asksOpened = useRef(new Set<DeviceKey>());
  useEffect(() => {
    for (const { device, cards, pms } of asks) {
      const opened = asksOpened.current.has(device);
      asksOpened.current.add(device);
      const steps = [...pms.values()].flatMap((own) => own.steps);
      for (const card of [...cards, ...steps]) {
        if (!card.arrived || announced.current.get(card.key)) continue;
        announced.current.set(card.key, true);
        const state = latest.current.devices.find(({ key }) => key === device)?.state;
        if (opened) announce({ device, id: card.conversationId }, { text: askTextOf(card, state), card: { key: card.key, hasMessage: card.askMessageId !== null } });
      }
    }
  }, [asks, announce]);

  useEffect(() => {
    const pending = timers.current;
    return () => {
      for (const timer of pending.values()) clearTimeout(timer);
      pending.clear();
    };
  }, []);

  const cardCount = [...cardCounts.values()].reduce((sum, count) => sum + count, 0);
  const reminded = cardCount + [...waiting].filter((key) => !asking.has(key)).length;
  useEffect(() => {
    document.title = reminded > 0 ? `(${reminded}) ${PRODUCT_NAME}` : PRODUCT_NAME;
  }, [reminded]);

  useEffect(() => {
    if (notifyEnabled) void subscribePush();
  }, [notifyEnabled]);

  // Browsers only grant notification permission from a user gesture, so request it here.
  const setEnabled = useCallback(async (on: boolean) => {
    if (!on) {
      saveNotifyPref(false);
      setNotifyPref(false);
      void unsubscribePush();
      return;
    }
    if (currentPermission() === "default") {
      try {
        await Notification.requestPermission();
      } catch {
      }
      setPermission(currentPermission());
    }
    const granted = currentPermission() === "granted";
    saveNotifyPref(granted);
    setNotifyPref(granted);
    if (granted) await subscribePush();
  }, []);

  const notify = useMemo<NotifySettings>(
    () => ({ permission, enabled: notifyEnabled, setEnabled }),
    [permission, notifyEnabled, setEnabled],
  );
  return { waiting, asking, cardCount, cardCounts, notify };
}

export function useWaitingReminders(state: HubState, viewing: ConversationId | null, onOpen: (conversationId: ConversationId, card: NoticedCard | null) => void) {
  const devices = useMemo(() => [{ key: LOCAL_DEVICE, name: "", state }], [state]);
  const reminders = useDeviceReminders(devices, viewing === null ? null : { device: LOCAL_DEVICE, id: viewing }, (ref, card) => onOpen(ref.id, card));
  const waiting = useMemo<ReadonlySet<ConversationId>>(() => new Set([...reminders.waiting].map(Number)), [reminders.waiting]);
  const asking = useMemo<ReadonlySet<ConversationId>>(() => new Set([...reminders.asking].map(Number)), [reminders.asking]);
  return { waiting, asking, notify: reminders.notify };
}
