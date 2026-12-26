import { createContext, useContext, useMemo } from "react";
import { isWorkReferenceSource, WORK_REFERENCE_VERSION } from "../shared/work-references.ts";
import type { WorkReference, WorkReferenceContext, WorkReferenceSource } from "../shared/work-references.ts";
import type { ShellContent, ShellModel } from "./components/WorkPanelShell.tsx";
import { useLiveRead } from "./data-view.ts";
import { deviceKeyOf } from "./devices.ts";
import { OpenReference } from "./use-work-reference.ts";
import { projectOfReference } from "./work-reference.ts";

export const ReferenceOwner = createContext<{ selfId: string | null; project: WorkReferenceSource | null }>({ selfId: null, project: null });

export function useReferenceOwner({ current, fleet: { selfId } }: ShellModel, { active }: ShellContent) {
  const pm = active?.pm;
  const project = active?.project;
  const deviceId = current.info.id;
  return useMemo(() => {
    const source = pm && pm.archivedAt == null && project?.status === "active" && project.pmId === pm.id
      ? { deviceId, pmId: pm.id, pmCreatedAt: pm.createdAt, projectId: project.id } : null;
    return { selfId, project: isWorkReferenceSource(source) ? source : null };
  }, [deviceId, selfId, pm, project]);
}

export function useReportedSource(device: string, report: { pmId: number; pmCreatedAt?: number; projectId?: number | null; conversationId: number; createdAt: number }) {
  const { selfId } = useContext(ReferenceOwner);
  const deviceId = device || selfId;
  const { pmId, pmCreatedAt, projectId, conversationId, createdAt } = report;
  const valid = useLiveRead(device, state => !!state && !!pmCreatedAt && !!projectId &&
    !!projectOfReference(state, { device, pmId, pmCreatedAt, projectId, conversationId, createdAt }));
  return useMemo(() => valid && deviceId && pmCreatedAt && projectId ? { deviceId, pmId, projectId, pmCreatedAt } : null,
    [valid, deviceId, pmId, projectId, pmCreatedAt]);
}

export function useProjectText(referenceVersion: unknown, createdAt: number, override?: WorkReferenceSource | null) {
  const { project } = useContext(ReferenceOwner);
  const source = override === undefined ? project : override;
  return useMemo(() => referenceVersion === WORK_REFERENCE_VERSION && source && source.pmCreatedAt <= createdAt
    ? { source, referenceVersion } : undefined, [source, referenceVersion, createdAt]);
}

export function useReferenceText(context?: WorkReferenceContext) {
  const open = useContext(OpenReference);
  const { selfId } = useContext(ReferenceOwner);
  return useMemo(() => !open || context?.referenceVersion !== WORK_REFERENCE_VERSION ? undefined : {
    context,
    open(ref: WorkReference) {
      const source = { ...ref.source, device: deviceKeyOf(ref.source.deviceId, selfId) };
      open({ source, kind: ref.kind, id: ref.kind === "worker" ? ref.workerId : ref.groupId });
    },
  }, [context, open, selfId]);
}
