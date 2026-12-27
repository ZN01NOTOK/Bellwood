import { useMemo, useRef } from "react";
import { useShallow } from "zustand/react/shallow";
import type { DeviceView } from "./devices.ts";
import type { RouterStreamEntry, RouterTurnDestination } from "./router-stream.ts";
import type { RouterTargetCandidate } from "./selectors.ts";

const fold = (name: string) => name.trim().toLowerCase();
const lead = (name: string) => fold(name).slice(0, 12);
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

function routerLabels(computers: ReadonlyMap<string, string>, targets: readonly RouterTargetCandidate[]) {
  const names = new Map<string, string>();
  for (const group of groupBy(targets, t => lead(t.label)).values()) {
    const byDevice = groupBy(group, t => t.deviceKey);
    for (const t of group) {
      const peers = byDevice.get(t.deviceKey)!;
      const computer = computers.get(t.deviceKey) ?? t.deviceName;
      const detail: string[] = [];
      if (byDevice.size > 1 || computer !== t.deviceName) detail.push(computer);
      if (peers.length > 1) {
        if (peers.some(other => other !== t && lead(other.pmName) === lead(t.pmName))) {
          detail.unshift(t.projectId === null ? `PM #${t.pmId}` : `Project #${t.projectId}`);
        } else detail.unshift(t.pmName);
      }
      names.set(t.key, qualify(detail.join(", "), t.label));
    }
  }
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
      ? qualify(computer, name) : name;
  }
  return { names, destination };
}

type Destination = (to: RouterTurnDestination) => string;

// Group the receipts themselves, including projects and computers no longer in the picker.
function receiptDetails(entries: readonly RouterStreamEntry[], destination: Destination) {
  const all = entries.flatMap(entry => entry.kind === "turn" ? entry.destinations.filter(to => !to.worker) : []);
  const details = new Map<RouterTurnDestination, string>();
  for (const group of groupBy(all, to => lead(destination(to))).values()) {
    if (group.length < 2) continue;
    const devices = groupBy(group, to => to.deviceKey);
    const hints = deviceHints(devices.keys());
    for (const [key, local] of devices) {
      const pms = groupBy(local, to => to.pmId);
      for (const [pmId, receipts] of pms) {
        const projects = new Set(receipts.map(to => to.projectId));
        for (const to of receipts) {
          const detail: string[] = [];
          if (devices.size > 1) detail.push(hints.get(key)!);
          if (pms.size > 1) detail.push(`PM #${pmId}`);
          if (projects.size > 1 && to.projectId != null) detail.push(`Project #${to.projectId}`);
          if (detail.length) details.set(to, detail.join(", "));
        }
      }
    }
  }
  return details;
}

export function useReceiptLabels(entries: readonly RouterStreamEntry[], destination: Destination): Destination {
  const found = useMemo(() => receiptDetails(entries, destination), [entries, destination]);
  const details = useShallow((values: typeof found) => values)(found);
  return useMemo(() => (to: RouterTurnDestination) => qualify(details.get(to) ?? "", destination(to)), [details, destination]);
}
