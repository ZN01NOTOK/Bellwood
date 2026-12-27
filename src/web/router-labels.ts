import { useMemo, useRef } from "react";
import { useShallow } from "zustand/react/shallow";
import type { DeviceView } from "./devices.ts";
import type { RouterStreamEntry, RouterTurnDestination } from "./router-stream.ts";
import type { RouterTargetCandidate } from "./selectors.ts";

const fold = (name: string) => name.trim().toLowerCase();
const lead = (name: string) => fold(name).replace(/\s+/g, " ").slice(0, 10);
const qualify = (detail: string, name: string) => detail ? `${detail} — ${name}` : name;

function groupBy<T, K>(items: readonly T[], keyOf: (item: T) => K) {
  const groups = new Map<K, T[]>();
  for (const item of items) {
    const key = keyOf(item);
    const group = groups.get(key);
    if (group) group.push(item);
    else groups.set(key, [item]);
  }
  return groups;
}

// The first difference of every adjacent sorted pair separates the entire set, regardless of menu order.
function deviceHints(keys: Iterable<string>) {
  const ids = [...new Set(keys)].filter(Boolean).sort();
  const positions = new Set<number>();
  for (let i = 1; i < ids.length; i++) {
    const id = ids[i]!;
    const index = [...id].findIndex((char, j) => char !== ids[i - 1]![j]);
    positions.add(index);
  }
  const offsets = [...positions].sort((a, b) => a - b);
  const hints = new Map<string, string>([["", "This computer"]]);
  for (const id of ids) {
    if (offsets.every(i => i < 8)) hints.set(id, id.slice(0, 8));
    else if (offsets.every(i => i >= id.length - 4)) hints.set(id, `…${id.slice(-4)}`);
    else if (offsets.length === 1) hints.set(id, `…${id.slice(offsets[0]! - 2, offsets[0]! + 2)}…`);
    else hints.set(id, offsets.map(i => id[i]).join("…"));
  }
  return hints;
}

function computerLabels(devices: readonly DeviceView[]) {
  const labels = new Map<string, string>();
  for (const group of groupBy(devices, d => lead(d.info.name)).values()) {
    const hints = deviceHints(group.map(d => d.key));
    for (const d of group) labels.set(d.key, group.length > 1 ? `${hints.get(d.key)} ${d.info.name}` : d.info.name);
  }
  return labels;
}

export function useRouterLabels(devices: readonly DeviceView[], targets: readonly RouterTargetCandidate[]) {
  const computers = useShallow(computerLabels)(devices);
  const last = useRef(targets);
  if (last.current.length !== targets.length || targets.some((t, i) => {
    const prior = last.current[i]!;
    return t.key !== prior.key || t.deviceName !== prior.deviceName || t.pmId !== prior.pmId || t.projectId !== prior.projectId ||
      t.projectName !== prior.projectName || t.pmName !== prior.pmName;
  })) last.current = targets;
  const projects = last.current;
  return useMemo(() => routerLabels(computers, projects), [computers, projects]);
}

type Address = RouterTurnDestination | RouterTargetCandidate;

function identity(to: Address) {
  return JSON.stringify([to.deviceKey, to.pmId, to.projectId, to.conversationId]);
}

// Resolve collisions on complete labels, including literal names that look like qualified ones.
function distinguish<T extends Address>(items: readonly T[], label: (item: T) => string) {
  const changes = new Map<T, string>();
  const groups = groupBy(items, item => lead(label(item)));
  const occupied = new Set(groups.keys());
  let duplicate = 1;
  for (const key of [...groups.keys()].sort()) {
    const group = groups.get(key)!;
    if (group.length === 1) continue;
    const addresses = groupBy(group, identity);
    if (addresses.size === 1) continue;
    const devices = new Set(group.map(item => item.deviceKey));
    const hints = deviceHints(devices);
    const qualified = group.filter(item => "label" in item && label(item) !== item.label);
    const retained = devices.size === 1 && qualified.length === 1 ? qualified[0] : undefined;
    for (const id of [...addresses.keys()].sort()) {
      const rows = addresses.get(id)!;
      const first = rows[0]!;
      if (first === retained) continue;
      const owner = "pmName" in first ? first.pmName : first.name;
      const computer = devices.size > 1 ? hints.get(first.deviceKey)! : "";
      const available = (part: string) => part !== "" && rows.every(row => !occupied.has(lead(qualify(part, label(row)))));
      const pm = `PM #${first.pmId}`;
      const choices = [computer, label(first).includes(owner) ? "" : owner, pm, first.projectId == null ? "" : `Project #${first.projectId}`];
      let prefix = choices.find(available);
      // Even all the ordinary qualifiers can be taken by literal names.
      while (prefix === undefined) {
        const alternate = `(${duplicate++}) ${pm}`;
        if (available(alternate)) prefix = alternate;
      }
      for (const row of rows) {
        const text = qualify(prefix, label(row));
        occupied.add(lead(text));
        changes.set(row, text);
      }
    }
  }
  return changes;
}

function routerLabels(computers: ReadonlyMap<string, string>, targets: readonly RouterTargetCandidate[]) {
  const names = new Map<string, string>();
  for (const group of groupBy(targets, t => lead(t.label)).values()) {
    const byDevice = groupBy(group, t => t.deviceKey);
    for (const t of group) {
      const computer = computers.get(t.deviceKey) ?? t.deviceName;
      const localPeers = byDevice.get(t.deviceKey)!.length > 1;
      const place = byDevice.size > 1 || computer !== t.deviceName;
      const name = localPeers ? qualify(t.pmName, t.label) : t.label;
      names.set(t.key, !place ? name : localPeers ? `${name} on ${t.deviceName}` : qualify(computer, name));
    }
  }
  for (const [target, title] of distinguish(targets, t => names.get(t.key)!)) names.set(target.key, title);
  const byKey = new Map(targets.map(t => [t.key, t]));
  function destination(to: RouterTurnDestination) {
    const candidate = byKey.get(`${to.deviceKey || "local"}:${to.conversationId}`);
    if (!to.worker && candidate && to.deviceName === candidate.deviceName &&
        to.pmId === candidate.pmId && to.projectId === candidate.projectId &&
        to.projectName === candidate.projectName && to.name === candidate.pmName) return names.get(candidate.key)!;
    const name = !to.worker && to.projectName && fold(to.projectName) !== fold(to.name)
      ? qualify(to.name, to.projectName) : to.name;
    const computer = to.deviceName || to.deviceKey;
    return computer && (computers.size > 1 || !to.self || computer !== computers.get(to.deviceKey))
      ? `${name} on ${computer}` : name;
  }
  return { names, destination };
}

type Destination = (to: RouterTurnDestination) => string;

export function useReceiptLabels(entries: readonly RouterStreamEntry[], destination: Destination): Destination {
  const found = useMemo(() => {
    const receipts = entries.flatMap(entry => entry.kind === "turn" ? entry.destinations.filter(to => !to.worker) : []);
    return distinguish(receipts, destination);
  }, [entries, destination]);
  const names = useShallow((values: typeof found) => values)(found);
  return useMemo(() => (to: RouterTurnDestination) => names.get(to) ?? destination(to), [names, destination]);
}
