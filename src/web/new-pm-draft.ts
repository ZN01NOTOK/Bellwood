import { useLayoutEffect, useMemo, useRef, useState } from "react";
import { MAX_PERSONA_BYTES, isSelectable, normalizeName, utf8Bytes, type ConversationId, type ServerInfo } from "../shared/index.ts";
import type { HubClient } from "./client.ts";
import { draftOf, settingOf, type AgentDraft } from "./components/AgentRows.tsx";
import { newPmDefaultVendor, newPmProviderNotice } from "./components/new-pm-provider.ts";
import { useClient } from "./device-scope.tsx";
import type { DeviceKey, DeviceStatus } from "./devices.ts";
import { errorText, nameError, type ErrorLike } from "./format.ts";
import { useModelCatalog, useModelCatalogs } from "./models.tsx";
import { useServerInfo } from "./server-info.tsx";

export interface NewPmDevice {
  key: DeviceKey;
  bootId?: string | null;
  name: string;
  status: DeviceStatus;
  client: HubClient;
  canWrite?: (codeMode?: boolean) => boolean;
  canReceiveCreated?: () => boolean;
  server: ServerInfo;
}

interface Submission {
  name: string;
  folder: string;
  persona: string;
  created: boolean;
}

export function canCreateOn(device: NewPmDevice, codeMode = false): boolean {
  return device.status === "online" && (!codeMode || (device.server.pmCodeMode === "bootId" && !!device.bootId)) && device.canWrite?.(codeMode) !== false;
}

export function useNewPmDevice(devices: readonly NewPmDevice[], defaultDevice: DeviceKey) {
  const [key, setKey] = useState(defaultDevice);
  const [pendingDevice, setPendingDevice] = useState<DeviceKey | null>(null);
  const device = devices.find(item => item.key === key);
  const confirmSwitch = () => {
    setPendingDevice(null);
    const target = devices.find(item => item.key === pendingDevice);
    if (!target || !canCreateOn(target)) return false;
    setKey(target.key);
    return true;
  };
  return { device, setKey, pendingDevice, setPendingDevice, confirmSwitch };
}

export function useNewPmDraft({ mobile, switching, canWrite, onCreated, failure = errorText, folderFailure = errorText }: {
  mobile: boolean;
  switching: boolean;
  canWrite: (codeMode?: boolean) => boolean;
  onCreated: (conversationId: ConversationId) => void;
  failure?: (reason: unknown) => ErrorLike;
  folderFailure?: (reason: unknown) => ErrorLike;
}) {
  const client = useClient();
  const allCatalogs = useModelCatalogs();
  const [name, setName] = useState("");
  const [folder, setFolder] = useState("");
  const [pickedAgent, setAgent] = useState<AgentDraft | null>(null);
  const defaultVendor = newPmDefaultVendor(allCatalogs);
  const defaultAgent = useMemo(() => draftOf({ vendor: defaultVendor, model: null, effort: null }), [defaultVendor]);
  const agent = pickedAgent ?? defaultAgent;
  const [persona, setPersona] = useState("");
  const [submitted, setSubmitted] = useState<Submission | null>(null);
  const locked = submitted !== null;
  const dirty = submitted
    ? name !== submitted.name || folder !== submitted.folder || persona !== submitted.persona
    : name !== "" || folder !== "" || persona !== "" || agent.vendor !== defaultVendor ||
      agent.modelChoice !== defaultAgent.modelChoice || agent.customModel !== "" || agent.effort !== "";
  const [desktopDraft, setDesktopDraft] = useState(!mobile);
  if (!mobile && !desktopDraft) setDesktopDraft(true);
  const protectEdits = desktopDraft && dirty;
  const keepOpen = switching || (locked && protectEdits);
  const successAction = useRef<"keep" | "navigate" | null>(null);
  useLayoutEffect(() => {
    successAction.current = keepOpen ? "keep" : "navigate";
    return () => { successAction.current = null; };
  }, [keepOpen]);
  const [error, setError] = useState<ErrorLike | null>(null);
  const [picking, setPicking] = useState(false);
  const [pickError, setPickError] = useState<ErrorLike | null>(null);
  const canPick = useServerInfo().folderPicker;

  const cleanName = normalizeName(name);
  const nameProblem = nameError(name);
  const personaTooLong = utf8Bytes(persona) > MAX_PERSONA_BYTES;
  const agentCatalog = useModelCatalog(agent.vendor);
  const agentResult = settingOf(agent, agentCatalog);
  const vendorUsable = isSelectable(agentCatalog.availability);
  const writable = canWrite();
  const canSubmit = writable && cleanName !== null && !personaTooLong && agentResult.ok && vendorUsable && !locked;
  const providerNotice = newPmProviderNotice(agentCatalog, allCatalogs);

  const pickFolder = async () => {
    if (!canWrite()) return;
    setPicking(true);
    setPickError(null);
    try {
      const startDir = folder.trim();
      const { path } = await client.postPickFolder(startDir ? { startDir } : {});
      if (path !== null) setFolder(path);
    } catch (err) {
      setPickError(folderFailure(err));
    } finally {
      setPicking(false);
    }
  };

  const sending = useRef(false);
  const submit = async (claudeCodeModeBootId?: string) => {
    if (sending.current || cleanName === null || !canSubmit || !agentResult.ok || !canWrite(claudeCodeModeBootId !== undefined)) return;
    sending.current = true;
    const draft = { name, folder, persona };
    setSubmitted({ ...draft, created: false });
    setError(null);
    try {
      const { vendor, model, effort } = agentResult.setting;
      const mainFolder = folder.trim();
      const res = await client.postCreatePm({
        ...(claudeCodeModeBootId !== undefined ? { claudeCodeModeBootId } : {}),
        name: cleanName,
        vendor,
        ...(model !== null ? { defaultModel: model } : {}),
        ...(effort !== null ? { effort } : {}),
        persona,
        ...(mainFolder ? { folder: mainFolder } : {}),
      });
      if (successAction.current === "keep") {
        setSubmitted({ ...draft, created: true });
      } else if (successAction.current === "navigate") {
        onCreated(res.conversationId);
        setSubmitted(null);
      }
    } catch (err) {
      setError(failure(err));
      setSubmitted(null);
    } finally {
      sending.current = false;
    }
  };

  const resetComputer = () => {
    setFolder("");
    setAgent(null);
    setError(null);
    setPickError(null);
  };
  return {
    name, setName, folder, setFolder, persona, setPersona, agent, setAgent, agentCatalog, agentResult, allCatalogs,
    dirty, protectEdits, submitted, locked, nameProblem, personaTooLong, providerNotice, writable, canSubmit,
    pickFolder, picking, pickError, setPickError, canPick, submit, error, clearError: () => setError(null), resetComputer,
  };
}
