import { conversationKey, isDeviceWritable, projectDeviceLabel, type DeviceView } from "./devices.ts";
import { displayedPm, type DesktopPins, type PinView } from "./desktop-pins.ts";
import { projectListOf } from "./project-list.ts";
import { listConversations, visibleSessionOf, type ConversationEntry } from "./selectors.ts";

const NO_ENTRIES: ConversationEntry[] = [];
const pinEntries = new WeakMap<PinView, { source: ConversationEntry; entry: ConversationEntry }>();

function withPins(key: string, entries: ConversationEntry[], pins?: DesktopPins) {
  if (!pins?.size) return entries;
  return entries.map(entry => {
    if (!entry.pm) return entry;
    const pin = pins.get(conversationKey(key, entry.pm.id));
    if (!pin) return entry;
    const cached = pinEntries.get(pin);
    if (cached?.source === entry) return cached.entry;
    const next = { ...entry, pm: displayedPm(entry.pm, pin) };
    pinEntries.set(pin, { source: entry, entry: next });
    return next;
  });
}

const activityCache = new WeakMap<DeviceView["state"]["sessions"], {
  conversations: DeviceView["state"]["conversations"];
  pending: DeviceView["state"]["pending"];
  busy: Set<number>;
}>();

function activityOf({ state }: DeviceView, entries: ConversationEntry[]) {
  const { sessions, conversations, pending } = state;
  const cached = activityCache.get(sessions);
  if (cached?.conversations === conversations && cached.pending === pending) return cached.busy;
  const busy = new Set(pending.filter(message => message.phase === "sending").map(message => message.conversationId));
  for (const entry of entries) {
    if ((visibleSessionOf(state, entry.id)?.activity ?? "idle") !== "idle") busy.add(entry.id);
  }
  activityCache.set(sessions, { conversations, pending, busy });
  return busy;
}

function groupOf(device: DeviceView, name: string, pins?: DesktopPins) {
  const { key, state, status } = device;
  const ready = state.phase === "ready";
  const entries = ready ? listConversations(state) : NO_ENTRIES;
  const writable = isDeviceWritable(status, state);
  const busy = writable ? activityOf(device, entries) : null;
  const row = (entry: ConversationEntry) => ({
    key, entry, writable, name,
    working: busy?.has(entry.id) ?? false,
  });
  const sections = projectListOf(withPins(key, entries, pins));
  return {
    key, name, status, writable, snapshot: ready,
    active: sections.active.map(row), pinned: sections.pinned.map(row), archived: sections.archived.map(row),
  };
}

type Group = ReturnType<typeof groupOf>;
export type SidebarRow = Group["active"][number];

function reuseGroup(next: Group, prev?: Group) {
  if (!prev || prev.name !== next.name || prev.status !== next.status || prev.snapshot !== next.snapshot || prev.writable !== next.writable) return next;
  let same = true;
  for (const section of ["active", "pinned", "archived"] as const) {
    if (next[section].length !== prev[section].length) same = false;
    const prior = new Map(prev[section].map(row => [row.entry, row]));
    next[section].forEach((row, i) => {
      const old = prior.get(row.entry);
      if (old !== prev[section][i]) same = false;
      if (old?.entry === row.entry && old.working === row.working) next[section][i] = old;
      else same = false;
    });
  }
  return same ? prev : next;
}

function aggregate(groups: Group[]) {
  const owners = new Map<string, string>();
  const sharedNames = new Set<string>();
  for (const group of groups) {
    for (const { entry } of [...group.active, ...group.pinned, ...group.archived]) {
      const owner = owners.get(entry.name);
      if (owner !== undefined && owner !== group.key) sharedNames.add(entry.name);
      owners.set(entry.name, group.key);
    }
  }
  return { groups, sharedNames, pinned: groups.flatMap(g => g.pinned), archived: groups.flatMap(g => g.archived) };
}

let previous = aggregate([]);
export function sidebarOf(devices: readonly DeviceView[], pins?: DesktopPins) {
  const byKey = new Map(previous.groups.map(g => [g.key, g]));
  const groups = devices.map(d => reuseGroup(groupOf(d, projectDeviceLabel(d, devices), pins), byKey.get(d.key)));
  if (groups.length !== previous.groups.length || groups.some((g, i) => g !== previous.groups[i])) previous = aggregate(groups);
  return previous;
}
