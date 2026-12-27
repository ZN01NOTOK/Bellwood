import { useMemo, useRef } from "react";
import { useShallow } from "zustand/react/shallow";
import { projectDeviceLabel, type DeviceView } from "./devices.ts";
import type { RouterStreamEntry, RouterTurnDestination } from "./router-stream.ts";
import type { RouterTargetCandidate } from "./selectors.ts";

const fold = (name: string) => name.trim().toLowerCase();

function computerLabels(devices: readonly DeviceView[]) {
  return new Map(devices.map((d) => [d.key, projectDeviceLabel(d, devices, fold)]));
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
  const groups = new Map<string, RouterTargetCandidate[]>();
  for (const target of targets) {
    const key = fold(target.label);
    const group = groups.get(key) ?? [];
    group.push(target);
    groups.set(key, group);
  }
  const names = new Map<string, string>();
  for (const group of groups.values()) {
    for (const t of group) {
      const peers = group.filter((other) => other.deviceKey === t.deviceKey && other !== t);
      const detail: string[] = [];
      if (peers.length && fold(t.pmName) !== fold(t.label)) detail.push(t.pmName);
      if (peers.some((other) => fold(other.pmName) === fold(t.pmName))) {
        detail.push(t.projectId === null ? `PM #${t.pmId}` : `Project #${t.projectId}`);
      }
      const computer = computers.get(t.deviceKey) ?? t.deviceName;
      const project = detail.length ? `${t.label} (${detail.join(", ")})` : t.label;
      names.set(t.key, group.length > peers.length + 1 || computer !== t.deviceName ? `${project} on ${computer}` : project);
    }
  }
  const duplicates = new Set<string>();
  const seen = new Set<string>();
  for (const name of names.values()) {
    if (seen.has(fold(name))) duplicates.add(fold(name));
    seen.add(fold(name));
  }
  const byKey = new Map(targets.map(t => [t.key, t]));
  for (const [key, name] of names) {
    if (!duplicates.has(fold(name))) continue;
    const t = byKey.get(key)!;
    names.set(key, `${name} (${t.deviceId}, PM #${t.pmId})`);
  }
  function destination(to: RouterTurnDestination) {
    const candidate = byKey.get(`${to.deviceKey || "local"}:${to.conversationId}`);
    if (!to.worker && candidate && to.deviceName === candidate.deviceName &&
        to.pmId === candidate.pmId && to.projectId === candidate.projectId &&
        to.projectName === candidate.projectName && to.name === candidate.pmName) return names.get(candidate.key)!;
    const name = !to.worker && to.projectName && fold(to.projectName) !== fold(to.name)
      ? `${to.projectName} (${to.name})` : to.name;
    const computer = to.deviceName || to.deviceKey;
    return computer && (computers.size > 1 || !to.self || computer !== computers.get(to.deviceKey))
      ? `${name} on ${computer}` : name;
  }
  return { names, destination };
}

type Destination = (to: RouterTurnDestination) => string;

// The visible history can contain several former projects that no longer appear in the picker.
function receiptConflicts(entries: readonly RouterStreamEntry[], destination: Destination) {
  const first = new Map<string, RouterTurnDestination>();
  const conflicts = new Set<string>();
  function compare(key: string, to: RouterTurnDestination, differs: (prior: RouterTurnDestination) => boolean) {
    const prior = first.get(key);
    if (!prior) first.set(key, to);
    else if (differs(prior)) conflicts.add(key);
  }
  for (const entry of entries) {
    if (entry.kind !== "turn") continue;
    for (const to of entry.destinations) {
      if (to.worker) continue;
      const label = fold(destination(to));
      const local = `${to.deviceKey}:${label}`;
      compare(`device:${label}`, to, prior => prior.deviceKey !== to.deviceKey);
      compare(`prefix:${to.deviceKey.slice(0, 8)}:${label}`, to, prior => prior.deviceKey !== to.deviceKey);
      compare(`pm:${local}`, to, prior => prior.pmId !== to.pmId);
      compare(`project:${to.pmId}:${local}`, to, prior => prior.projectId !== to.projectId);
    }
  }
  return conflicts;
}

export function useReceiptLabels(entries: readonly RouterStreamEntry[], destination: Destination): Destination {
  const found = useMemo(() => receiptConflicts(entries, destination), [entries, destination]);
  const conflicts = useShallow((values: Set<string>) => values)(found);
  return useMemo(() => (to: RouterTurnDestination) => {
    const label = destination(to);
    if (to.worker || !conflicts.size) return label;
    const key = fold(label);
    const detail: string[] = [];
    if (conflicts.has(`device:${key}`)) {
      const short = to.deviceKey.slice(0, 8);
      detail.push(conflicts.has(`prefix:${short}:${key}`) ? to.deviceKey : short || "This computer");
    }
    const local = `${to.deviceKey}:${key}`;
    if (conflicts.has(`pm:${local}`)) detail.push(`PM #${to.pmId}`);
    if (to.projectId != null && conflicts.has(`project:${to.pmId}:${local}`)) detail.push(`Project #${to.projectId}`);
    return detail.length ? `${label} (${detail.join(", ")})` : label;
  }, [conflicts, destination]);
}
