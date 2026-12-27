import type { WorkReferenceSource } from "../shared/work-references.ts";
import type { RouterReportItem } from "../shared/index.ts";
import type { WorkPage } from "../shared/task-groups.ts";
import type { ShellModel } from "./components/WorkPanelShell.tsx";
import { ApiError } from "./client.ts";
import { completedWorkKey } from "./query-client.ts";
import { endsAccess, refuseRead } from "./read-cache.ts";
import { refuseWork } from "./work-refresh.ts";
import { deviceKeyOf, isDeviceWritable } from "./devices.ts";
import { holdRead } from "./read-scope.ts";
import type { HubState } from "./state.ts";
import { briefingTarget } from "./router-stream.ts";

type ProjectIdentity = WorkReferenceSource & { device: string };

type BriefSource = Pick<RouterReportItem, "pmId" | "projectId" | "createdAt" | "conversationId"> & { device: string; pmCreatedAt?: number };
export type ReferenceRequest = {
  source: ProjectIdentity | BriefSource;
  kind: "worker" | "group" | "workerConversation";
  id: number;
  deviceKey?: string;
};

export function desktopBriefingLink(target: string) {
  const link = briefingTarget(target);
  if (link.kind !== "worker" && link.kind !== "workerConversation") return link;
  if (!Number.isSafeInteger(link.id) || link.id <= 0) return { kind: "plain" } as const;
  return link;
}

export function projectOfReference(state: HubState, source: ReferenceRequest["source"]) {
  const pm = state.pms.find(p => p.id === source.pmId);
  const project = state.projects.find(p => p.id === source.projectId);
  if (!pm || pm.archivedAt != null || !project || project.status !== "active" || project.pmId !== pm.id) return;
  const parent = state.conversations[project.conversationId]?.conversation;
  if (!parent || parent.pmId !== pm.id || parent.purgedAt != null || parent.kind !== "pm") return;
  if (source.pmCreatedAt !== undefined) {
    if (pm.createdAt !== source.pmCreatedAt) return;
  }
  if ("conversationId" in source && (parent.id !== source.conversationId || !(Math.max(pm.createdAt, project.createdAt, parent.createdAt) <= source.createdAt))) return;
  return project;
}

function referencedWorker(state: HubState, ref: ReferenceRequest, device: string) {
  const view = ref.kind === "worker" ? Object.values(state.conversations).find(v => v.workerId === ref.id)
    : state.conversations[ref.id];
  const row = view?.conversation;
  if (!row || !view.workerId || row.kind !== "worker" || view.workerKind === "side_chat" || row.purgedAt != null ||
      row.pmId == null || row.projectId == null || (ref.kind === "workerConversation" && row.id !== ref.id)) return;
  if (device === ref.source.device) {
    if (row.pmId !== ref.source.pmId || row.projectId !== ref.source.projectId) return;
  } else {
    const pm = state.pms.find(p => p.id === row.pmId);
    if (!pm || !projectOfReference(state, { device, deviceId: device, pmId: pm.id, pmCreatedAt: pm.createdAt, projectId: row.projectId })) return;
  }
  return row;
}

export type Destination =
  | { kind: "worker"; device: string; conversationId: number }
  | { kind: "group"; device: string; pmId: number; conversationId: number; first: Extract<WorkPage, { kind: "members" }> };

function connected(fleet: ShellModel["fleet"], key: string) {
  const device = fleet.devices.find(d => d.key === key);
  if (!device) return;
  const hub = fleet.hub(key);
  if (hub.key === key && isDeviceWritable(device.status, hub.state)) return hub;
}

export async function resolveReference(model: ShellModel, ref: ReferenceRequest, signal: AbortSignal) {
  const { fleet } = model;
  const { source, kind, id } = ref;
  if (!Number.isSafeInteger(id) || id <= 0) return;
  const device = ref.deviceKey === undefined ? source.device : deviceKeyOf(ref.deviceKey, fleet.selfId);
  if (device !== source.device && kind !== "workerConversation") return;
  const sameDevice = (devices: ShellModel["fleet"]) => !("deviceId" in source) || source.deviceId === (source.device || devices.selfId);
  if (!sameDevice(fleet)) return;
  const origin = connected(fleet, source.device);
  const hub = connected(fleet, device);
  if (!origin || !hub) return;
  const parent = projectOfReference(origin.state, source);
  if (!parent) return;
  const held = holdRead({ device: source.device, pmId: source.pmId, projectId: parent.id });
  const start = hub.state.snapshotRev;
  const from = origin.state.snapshotRev;
  const valid = (model: ShellModel) => !signal.aborted && sameDevice(model.fleet) && held() && connected(model.fleet, device) === hub &&
    connected(model.fleet, source.device) === origin && origin.state.snapshotRev === from && hub.state.snapshotRev === start &&
    projectOfReference(origin.state, source)?.conversationId === parent.conversationId;
  if (kind === "group") {
    if (!hub.state.groupsEnabled) return;
    const pmId = parent.pmId;
    const revision = hub.state.workRevision?.[pmId];
    let first: WorkPage;
    try {
      first = await hub.client.fetchWorkPage(pmId, { window: "members", groupId: id, section: "active" }, signal);
    } catch (error) {
      if (valid(model) && error instanceof ApiError && endsAccess(error)) {
        refuseWork(model.qc, device, pmId, error);
        refuseRead(model.qc, completedWorkKey(device, pmId), error);
      }
      return;
    }
    if (first.kind !== "members" || first.section !== "active" || first.pmId !== pmId || first.group.id !== id) return;
    return (model: ShellModel): Destination | undefined => valid(model) && hub.state.groupsEnabled && revision === hub.state.workRevision?.[pmId]
      ? { kind, device, pmId, conversationId: parent.conversationId, first } : undefined;
  }
  const find = () => referencedWorker(hub.state, ref, device);
  if (!find()) await hub.lookupReference(kind, id);
  const worker = find();
  if (!worker) return;
  const current = holdRead({ device, pmId: worker.pmId, conversationId: worker.id });
  return (model: ShellModel): Destination | undefined => {
    const row = find();
    if (valid(model) && current() && row?.id === worker.id && row.createdAt === worker.createdAt) {
      return { kind: "worker", device, conversationId: row.id };
    }
  };
}
