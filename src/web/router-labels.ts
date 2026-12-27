import { useMemo, useRef } from "react";
import { useShallow } from "zustand/react/shallow";
import { projectDeviceLabel, type DeviceView } from "./devices.ts";
import type { RouterTurnDestination } from "./router-stream.ts";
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
    return t.key !== prior.key || t.pmId !== prior.pmId || t.projectId !== prior.projectId ||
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
    if (!to.worker && candidate && to.pmId === candidate.pmId && to.projectId === candidate.projectId &&
        to.projectName === candidate.projectName && to.name === candidate.pmName) return names.get(candidate.key)!;
    const name = to.worker ? to.name : to.projectName ?? to.name;
    const computer = computers.get(to.deviceKey) ?? to.deviceKey;
    return computers.size > 1 || !to.self ? `${name} on ${computer}` : name;
  }
  return { names, destination };
}
