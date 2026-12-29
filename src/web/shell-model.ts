import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  AgentVendor,
  ConversationId,
  DesktopWindowMinSizeRequest,
  Message,
  MessageId,
  PersonaChangeId,
  PmId,
  WorkerId,
} from "../shared/index.ts";
import type { CapabilityScopeChoice } from "./components/CapabilityScopeSwitch.tsx";
import { useDevices } from "./devices-store.ts";
import { draftOwners } from "./draft-owners.ts";
import { useDesktopPins } from "./desktop-pins.ts";
import type { DeviceStoreLookup } from "./forward-reply.ts";
import { LOCAL_DEVICE, conversationKey, deviceKeyOf, deviceNotices, isDeviceWritable, isReadOnly, routeDeviceOf, type DeviceKey } from "./devices.ts";
import { useHubQueryClient } from "./query-client.ts";
import { railComputersOf } from "./rail-model.ts";
import { accountIdOf } from "./read-cache.ts";
import { routerHostStateOf, useRouterHost } from "./router-host.ts";
import {
  activeGraphsOf,
  fleetRouterView,
  hasFetchedQuotaSession,
  listConversations,
  pendingAsks,
  quotaResetTimes,
  messageVendorOf,
  workerLineOf,
  workersOf,
  type ConversationEntry,
  type WorkerEntry,
} from "./selectors.ts";
import { NO_PM_WAITING } from "./waiting-cards.ts";
import { withoutEndedApprovals } from "./waiting-state.ts";
import { graphsAsk, type WorkWaiting } from "./work-overview-model.ts";
import { totalRunningWorkers } from "../shared/reminders.ts";
import { openCard } from "./kept-cards.ts";
import { useDeviceReminders, type ConversationRef, type NoticedCard } from "./notify.ts";
import { useAccount } from "./settings-model.ts";
import { draftRevision, useDraftStore, useStagingStore } from "./upload.ts";
import { mobileBack } from "./mobile/back.ts";
import type { InfoPage, SettingsSection } from "./route.ts";
import { useWorkbenchNav } from "./workbench-nav.ts";
import { liveWorkerSource, type WorkerSource } from "./worker-source.ts";
import {
  accountSettingsTarget,
  newPmDevicesOf,
  useDeviceSettings,
  usePruneStaleDrafts,
  useStableComputerPms,
  useStableRailInputs,
  useStableSettingsComputers,
  useWindowDrag,
} from "./shell-actions.ts";
import { defaultLookOf } from "../shared/slimes.ts";
import { useRerenderAt } from "./useRerenderAt.ts";
import type { WorkPanelTab } from "./work-panel-model.ts";

const NO_LOOK = defaultLookOf(0);
export const ROUTER_DRAFT_KEY = "router";
const EMPTY_ENTRIES: ConversationEntry[] = [];
const EMPTY_WORKERS: WorkerEntry[] = [];
const EMPTY_ASKS: Message[] = [];

declare global {
  interface Window {
    webkit?: {
      messageHandlers?: {
        hubStatus?: { postMessage: (payload: { runningWorkers: number; askingCount: number; waitingCount: number }) => void };
        windowDrag?: { postMessage: (payload: { doubleClick: boolean }) => void };
        windowMinSize?: { postMessage: (payload: DesktopWindowMinSizeRequest) => void };
      };
    };
  }
}

const RIGHT_RAIL_KEY = "agent-hub.rightRail";
const WORK_TAB_KEY = "agent-hub.workPanel.tab";
export const PROVIDERS_GUIDED_KEY = "agent-hub.providersGuided";

type RememberedWorkTab = Exclude<WorkPanelTab, "info">;

const loadWorkTab = (): RememberedWorkTab => {
  try {
    return localStorage.getItem(WORK_TAB_KEY) === "completed" ? "completed" : "active";
  } catch {
    return "active";
  }
};
const saveWorkTab = (tab: RememberedWorkTab) => {
  try {
    localStorage.setItem(WORK_TAB_KEY, tab);
  } catch {
  }
};

const loadProvidersGuided = () => {
  try {
    return (
      localStorage.getItem(PROVIDERS_GUIDED_KEY) === "1" ||
      sessionStorage.getItem(PROVIDERS_GUIDED_KEY) === "1"
    );
  } catch {
    return false;
  }
};

const saveProvidersGuided = () => {
  try {
    localStorage.setItem(PROVIDERS_GUIDED_KEY, "1");
  } catch {
    try {
      sessionStorage.setItem(PROVIDERS_GUIDED_KEY, "1");
    } catch {
    }
  }
};

const loadRailClosed = () => {
  try {
    return localStorage.getItem(RIGHT_RAIL_KEY) === "closed";
  } catch {
    return false;
  }
};
const saveRailClosed = (closed: boolean) => {
  try {
    if (closed) localStorage.setItem(RIGHT_RAIL_KEY, "closed");
    else localStorage.removeItem(RIGHT_RAIL_KEY);
  } catch {
  }
};

function reuseEntryList(prev: ConversationEntry[], next: ConversationEntry[]): ConversationEntry[] {
  if (prev.length !== next.length) return next;
  for (let i = 0; i < next.length; i++) if (next[i] !== prev[i]) return next;
  return prev;
}

const EMPTY_NEW_PM_DEVICES: never[] = [];

/** Opens Router at one card, for a card that has no place in a chat. */
function useRouterCard(selectRouter: () => void) {
  const [key, setKey] = useState<string | null>(null);
  const open = useCallback((card: string) => {
    setKey(card);
    selectRouter();
  }, [selectRouter]);
  const shown = useCallback(() => setKey(null), []);
  return useMemo(() => ({ key, open, shown }), [key, open, shown]);
}

export function useShellModel({ mobile }: { mobile: boolean }) {
  const qc = useHubQueryClient();
  const fleet = useDevices();
  const navigation = useWorkbenchNav();
  const { nav, openPage: navigate, replacePage: replace, repairPage, openSettings: showSettings, showSettingsSection } = navigation;
  const route = nav.page;
  const [startedInColumns] = useState(!mobile);
  const [pendingCreated, setPendingCreated] = useState<ConversationRef | null>(null);
  const [pickedDevice, setPickedDevice] = useState<DeviceKey | null>(null);
  const [workerSource, setWorkerSource] = useState<WorkerSource | null>(null);
  const prevEntriesRef = useRef<ConversationEntry[]>(EMPTY_ENTRIES);
  const devicesRef = useRef(fleet.devices);
  devicesRef.current = fleet.devices;
  const effectivePickedDevice = route === null ? pickedDevice : null;
  const local = fleet.devices[0]!;
  const routedDevice = route !== null && route.view !== "router"
    ? fleet.devices.find((d) => d.key === deviceKeyOf(route.device, fleet.selfId))
    : undefined;
  const pickedView = effectivePickedDevice === null ? undefined : fleet.devices.find((d) => d.key === effectivePickedDevice);
  const current = routedDevice ?? pickedView ?? local;
  const routerActive = route?.view === "router" || (route === null && pickedDevice === null);
  const defaultSettingsDevice: DeviceKey =
    routerActive || current.key === LOCAL_DEVICE || current.status !== "online" ? LOCAL_DEVICE : current.key;
  const defaultSettingsDeviceRef = useRef<DeviceKey>(defaultSettingsDevice);
  defaultSettingsDeviceRef.current = defaultSettingsDevice;
  const hub = fleet.hub(current.key);
  const { state } = current;
  const remote = current.key !== LOCAL_DEVICE;
  const resetTimes = useMemo(() => quotaResetTimes(state), [state.sessions]);
  useRerenderAt(resetTimes);
  const { status: account } = useAccount({ enabled: fleet.managed && fleet.devices.length > 1 });
  const accountId = account === null ? undefined : accountIdOf(account);
  const owners = useMemo(() => draftOwners(fleet.devices, fleet.listed, accountId), [fleet.devices, fleet.listed, accountId]);
  const drafts = useDraftStore<string>(true, owners);
  const staging = useStagingStore<string>(!mobile);
  const [projectSearch, setProjectSearch] = useState("");
  const [creationDevice, setCreationDevice] = useState<DeviceKey>(LOCAL_DEVICE);
  const [creating, setCreating] = useState(false);
  const openSettings = useCallback(() => showSettings({ device: defaultSettingsDeviceRef.current }), [showSettings]);
  const openSettingsSection = useCallback((section: SettingsSection, device?: DeviceKey, capabilityScope?: CapabilityScopeChoice) => {
    if (nav.settings === null) showSettings({ section, device: device ?? defaultSettingsDeviceRef.current, ...(capabilityScope !== undefined ? { capabilityScope } : {}) });
    else if (device !== undefined || capabilityScope !== undefined) showSettings({ section, device: device ?? nav.settings.device, ...(capabilityScope !== undefined ? { capabilityScope } : {}) });
    else showSettingsSection(section);
  }, [nav.settings, showSettings, showSettingsSection]);
  const openManageProviders = useCallback((target: DeviceKey) => {
    setCreating(false);
    showSettings({ section: "providers", device: target });
  }, [showSettings]);
  const [providersGuided, setProvidersGuided] = useState(loadProvidersGuided);
  const [railClosed, setRailClosed] = useState(loadRailClosed);
  const [railPeek, setRailPeek] = useState<string | null>(null);
  const [workTab, setWorkTabState] = useState<RememberedWorkTab>(loadWorkTab);
  const setWorkTab = useCallback((tab: RememberedWorkTab) => {
    setWorkTabState(tab);
    saveWorkTab(tab);
  }, []);
  const [focus, setFocus] = useState<{ id: MessageId; n: number } | null>(null);

  const clearFocus = useCallback(() => setFocus(null), []);

  const entries = useMemo(() => listConversations(state), [state.conversations, state.pms, state.projects, state.folders]);
  const routeOnCurrentDevice = route?.device === undefined || routedDevice !== undefined;
  const profilePm = route?.view === "profile" && routeOnCurrentDevice ? route.pmId : null;
  const profile = profilePm === null ? null : (state.pms.find((p) => p.id === profilePm) ?? null);
  const profilePage =
    route?.view === "profile" && !(profile?.archivedAt != null && route.page === "capabilities")
      ? (route.page ?? null)
      : null;
  const workerCandidate = route?.view === "worker" && routeOnCurrentDevice ? state.conversations[route.id] : undefined;
  const wrongWorkerKind = workerCandidate !== undefined && workerCandidate.conversation.kind !== "worker";
  const openWorker = route?.view === "worker" && routeOnCurrentDevice && !wrongWorkerKind ? route.id : null;
  const workerView = openWorker === null ? undefined : workerCandidate;
  const routedEntry =
    route === null || route.view === "router" || !routeOnCurrentDevice || state.phase !== "ready"
      ? undefined
      : route.view === "conversation"
        ? entries.find((e) => e.id === route.id)
        : route.view === "worker"
          ? entries.find((e) => e.pm !== null && e.pm.id === workerView?.conversation.pmId)
          : entries.find((e) => e.pm?.id === route.pmId);
  const awaitingCreated = pendingCreated !== null && route?.view === "conversation" &&
    route.id === pendingCreated.id && deviceKeyOf(route.device, fleet.selfId) === pendingCreated.device &&
    (routedEntry?.pm == null);
  const explicitProject = route?.view === "conversation" || route?.view === "profile";
  const unresolvedProject = explicitProject && (routedEntry === undefined || awaitingCreated ||
    (route.view === "conversation" && state.conversations[route.id]?.conversation.kind === "pm" && routedEntry.pm === null));
  const firstUnarchived = entries.find((e) => e.pm?.archivedAt == null) ?? entries[0];
  const openSource = liveWorkerSource(workerSource, route, current.key);
  // Until a Worker's owner is known, only the PM this opening came from may take the main area; never a fallback PM.
  const keptEntry = route?.view === "worker" && workerView === undefined && openSource?.entryId != null
    ? entries.find((e) => e.id === openSource.entryId)
    : undefined;
  const allowFallback = startedInColumns && route?.view !== "worker" && route?.view !== "files";
  const active = routerActive || unresolvedProject || !routeOnCurrentDevice ? null : (routedEntry ?? keptEntry ?? (route === null || allowFallback ? firstUnarchived : null) ?? null);
  const select = useCallback(
    (ref: ConversationRef) => {
      setPickedDevice(mobile ? ref.device : null);
      navigate({ view: "conversation", id: ref.id, ...routeDeviceOf(ref.device) }, mobile && route !== null);
    },
    [navigate, mobile, route],
  );
  const selectRouter = useCallback(() => {
    if (!mobile) setPickedDevice(null);
    navigate({ view: "router" }, mobile && route !== null);
  }, [navigate, mobile, route]);
  const selectComputer = useCallback((key: DeviceKey) => setPickedDevice(key), []);
  const activeId = active?.id ?? null;
  const reminderDevices = useMemo(() => fleet.devices.map((d) => ({ key: d.key, name: d.info.name, state: d.state })), [fleet.devices]);
  const routerCard = useRouterCard(selectRouter);
  const { open: openRouterCard } = routerCard;
  const openReminder = useCallback((ref: ConversationRef, card: NoticedCard | null) => {
    if (card?.hasMessage === false) return openRouterCard(card.key);
    if (card) openCard(card.key);
    select(ref);
  }, [select, openRouterCard]);
  const reminders = useDeviceReminders(reminderDevices, activeId === null ? null : { device: current.key, id: activeId }, openReminder);
  const runningWorkers = useMemo(
    () => fleet.devices.reduce((sum, d) => (d.state.phase !== "ready" ? sum : sum + totalRunningWorkers(d.state)), 0),
    [fleet.devices],
  );
  const askingCount = reminders.cardCount;
  const waitingCount = reminders.waiting.size;
  useEffect(() => {
    window.webkit?.messageHandlers?.hubStatus?.postMessage({ runningWorkers, askingCount, waitingCount });
  }, [runningWorkers, askingCount, waitingCount]);

  useWindowDrag();

  const shellReady = local.state.phase === "ready" &&
    !(route?.device !== undefined && routedDevice === undefined && !fleet.listed);

  const localClientRef = fleet.hub(LOCAL_DEVICE).client;
  const shouldCheckFirstRunProviders =
    startedInColumns && shellReady && !providersGuided;
  const markProvidersGuided = useCallback(
    (openProviders: boolean) => {
      setProvidersGuided(true);
      saveProvidersGuided();
      if (openProviders) openManageProviders(LOCAL_DEVICE);
    },
    [openManageProviders],
  );

  useEffect(() => {
    if (fleet.listed && !fleet.managed && nav.settings?.section === "computers") openSettings();
  }, [fleet.listed, fleet.managed, nav.settings?.section, openSettings]);
  const unknownDevice = fleet.listed && route?.device !== undefined && routedDevice === undefined;
  const localEntries = useMemo(
    () => (local.state.phase === "ready" ? (local.key === current.key ? entries : listConversations(local.state)) : []),
    [local.state, local.key, current.key, entries],
  );
  const lastLocal = useRef<ConversationId | null>(null);
  useEffect(() => {
    if (current.key === LOCAL_DEVICE && route?.view === "conversation" && activeId !== null) lastLocal.current = activeId;
    if (unknownDevice) {
      const target = mobile ? localEntries.find(e => e.pm?.archivedAt == null) ?? localEntries[0]
        : creating && localEntries.find(e => e.id === lastLocal.current && e.pm?.archivedAt == null);
      if (target && route?.view !== "worker" && route?.view !== "files") repairPage({ view: "conversation", id: target.id });
      else repairPage({ view: "router" });
    }
  }, [unknownDevice, mobile, creating, localEntries, repairPage, route?.view, current.key, activeId]);
  useEffect(() => {
    if (pendingCreated !== null && !awaitingCreated) setPendingCreated(null);
  }, [pendingCreated, awaitingCreated]);
  usePruneStaleDrafts(fleet.devices, fleet.listed, pendingCreated, drafts, ROUTER_DRAFT_KEY, owners, staging);
  const missingWorker = state.phase === "ready" && workerView === undefined ? openWorker : null;
  const missingMobileConversation = mobile && route?.view === "conversation" && routeOnCurrentDevice &&
    state.phase === "ready" && !awaitingCreated && state.conversations[route.id] === undefined ? route.id : null;
  const lookupId = missingWorker ?? missingMobileConversation;
  const lookupStatus = lookupId === null ? undefined : state.lookups[lookupId];
  useEffect(() => {
    if (lookupId !== null && lookupStatus === undefined) hub.ensureConversation(lookupId);
  }, [hub, lookupId, lookupStatus]);
  const retryWorkerLookup = useCallback(() => {
    if (missingWorker !== null) hub.ensureConversation(missingWorker);
  }, [hub, missingWorker]);
  const validFiles = route?.view === "files" && routedEntry?.pm != null && routedEntry.pm.archivedAt == null;
  const missingProfile = mobile && profilePm !== null && profile === null &&
    !entries.some(entry => state.conversations[entry.id]?.conversation.pmId === profilePm);
  const invalidRoute = shellReady && routeOnCurrentDevice && state.phase === "ready" &&
    ((route?.view === "files" && !validFiles) || wrongWorkerKind || missingProfile || (mobile && lookupStatus === "missing"));
  useEffect(() => {
    if (invalidRoute) repairPage(mobile ? null : { view: "router" });
  }, [invalidRoute, mobile, repairPage]);

  const here = useMemo(() => routeDeviceOf(current.key), [current.key]);
  const keyOf = useCallback((id: ConversationId) => conversationKey(current.key, id), [current.key]);
  useEffect(() => {
    if (workerSource !== null && openSource === null) setWorkerSource(null);
  }, [workerSource, openSource]);
  const stateRef = useRef(state);
  stateRef.current = state;
  const openWorkerConversation = useCallback(
    (id: ConversationId, sideChat = false) => {
      if (route?.view === "worker" && route.id === id) return;
      setWorkerSource({ device: current.key, id, entryId: activeId });
      navigate({ view: "worker", id, ...here }, mobile ? route?.view === "worker" && !sideChat && stateRef.current.conversations[id]?.workerKind !== "side_chat" : sideChat);
    },
    [navigate, here, mobile, route, current.key, activeId],
  );
  const actions = useMemo(
    () => ({
      retry: state.retry,
      onRetryMessage: (messageId: number, vendor?: AgentVendor) => void hub.retryMessage(messageId, vendor),
      onOpenWorker: openWorkerConversation,
      onRevertPersona: async (changeId: PersonaChangeId) => {
        await hub.client.postRevertPersonaChange(changeId);
      },
      vendorOf: (id: ConversationId, sessionId?: number | null) => messageVendorOf(stateRef.current, id, sessionId),
    }),
    [state.retry, hub, openWorkerConversation],
  );
  const send = useCallback(
    (id: ConversationId, text: string, files: File[]) => {
      const key = keyOf(id);
      const slot = drafts.of(key);
      const pick = slot.getPick();
      if (files.length === 0 && !text.startsWith("/")) {
        slot.set("");
        slot.setPick(null);
        hub.send(id, text, pick);
        return;
      }
      const revision = draftRevision(slot);
      const staged = staging.of(key);
      const pending = files.length ? hub.sendWithFiles(id, text, files, pick) : hub.sendChecked(id, text, pick);
      return pending.then(() => {
        if (draftRevision(slot) === revision) slot.clearIfMatch(text);
        slot.clearPickIfMatch(pick);
        if (files.length) staged.removeSent(files);
      });
    },
    [keyOf, drafts, hub, staging],
  );
  const handleLoadOlder = useCallback((id: ConversationId) => void hub.loadOlder(id), [hub]);
  const openProfile = useCallback(
    (pmId: PmId, page?: InfoPage) => navigate({ view: "profile", pmId, ...(page === undefined ? {} : { page }), ...here }),
    [navigate, here],
  );
  const quotaFetchable = useMemo(() => hasFetchedQuotaSession(state), [state.sessions]);
  const workerLine = useMemo(() => (openWorker === null ? null : workerLineOf(state, openWorker)), [state.conversations, openWorker]);
  const railPm = active?.pm?.id ?? null;
  const railWorkers = useMemo(() => railPm === null ? EMPTY_WORKERS : workersOf(state, railPm),
    [state.conversations, state.sessions, state.waiting, state.groupsEnabled, railPm]);
  const ensureWorkers = useCallback((ids: WorkerId[]) => hub.ensureWorkers(ids), [hub]);
  const railAsks = useMemo(() => (mobile && active ? pendingAsks(state, active.id) : EMPTY_ASKS), [mobile, state.conversations, state.pms, state.pending, active?.id]);
  const railOpenPm = active?.pm?.archivedAt == null ? railPm : null;
  useEffect(() => (railOpenPm === null ? undefined : hub.waiting.watch(railOpenPm)), [hub, railOpenPm]);
  const pmWaiting = (railOpenPm === null ? undefined : fleet.waiting.get(current.key)?.pms.get(railOpenPm)) ?? NO_PM_WAITING;
  const railWaiting = useMemo<WorkWaiting>(() => ({
    cards: pmWaiting.cards,
    steps: pmWaiting.steps,
    loading: railOpenPm !== null && current.status === "online" && !pmWaiting.stepsRead && pmWaiting.error === null,
    retry: railOpenPm === null || pmWaiting.error === null ? null : () => hub.waiting.retry(railOpenPm),
  }), [pmWaiting, railOpenPm, current.status, hub]);
  const railProjectId = active?.project?.id ?? null;
  const railGraphs = useMemo(() => withoutEndedApprovals(activeGraphsOf(state, railProjectId), state.waiting), [state.activeTaskGraphs, state.waiting.settled, railProjectId]);
  const { offline: rawOffline, link: rawLink } = deviceNotices(current);
  const offline = useMemo(
    () => (rawOffline === null ? null : { name: rawOffline.name, lastOnlineAt: rawOffline.lastOnlineAt }),
    [rawOffline?.name, rawOffline?.lastOnlineAt],
  );
  const link = useMemo(
    () => (rawLink === null ? null : { readOnly: rawLink.readOnly, waiting: rawLink.waiting }),
    [rawLink?.readOnly, rawLink?.waiting],
  );
  const openNewPm = useCallback((key: DeviceKey = current.key) => {
    setCreationDevice(key);
    setCreating(true);
  }, [current.key]);
  const refreshFleet = useCallback(() => void fleet.refresh(), [fleet.refresh]);
  const deviceSettings = useDeviceSettings(fleet.managed, fleet.devices, refreshFleet);
  const created = useCallback(
    (device: string, conversationId: ConversationId) => {
      setCreating(false);
      setPendingCreated({ device, id: conversationId });
      select({ device, id: conversationId });
    },
    [select],
  );
  const profileEntry = profile ? entries.find((e) => e.pm?.id === profile.id) : undefined;
  const hasOpenGroups = !mobile && railOpenPm !== null && state.groupsEnabled && state.openGroupPmIds?.includes(railOpenPm);
  const railNeedsYou = hasOpenGroups || railGraphs.length > 0 || railWorkers.some((w) => !w.ended && w.workerKind !== "side_chat");
  const railAttention = mobile ? graphsAsk(railWaiting, railGraphs) : railWaiting.cards.length + railWaiting.steps.length > 0;
  const peekKey = railPm === null ? null : conversationKey(current.key, railPm);
  const railPeeking = railPeek !== null && railPeek === peekKey;
  const railOpen = active !== null && !railClosed && (railNeedsYou || railPeeking);
  const toggleRail = useCallback(
    (forceOpen?: boolean) => {
      const closed = forceOpen === undefined ? railOpen : !forceOpen;
      setRailClosed(closed);
      saveRailClosed(closed);
      setRailPeek(closed ? null : peekKey);
    },
    [railOpen, peekKey],
  );
  const openAsk = useCallback(
    (messageId: MessageId) => {
      if (active && openWorker !== null) {
        const parent = { view: "conversation", id: active.id, ...here } as const;
        if (!mobile) navigate(parent);
        else mobileBack(parent, replace);
      }
      setFocus((f) => ({ id: messageId, n: (f?.n ?? 0) + 1 }));
    },
    [active, openWorker, here, mobile, navigate, replace],
  );
  const sidebarActive = profileEntry?.id ?? activeId;
  const sidebarActiveRef = useMemo(
    () => (sidebarActive === null ? null : { device: current.key, id: sidebarActive }),
    [current.key, sidebarActive],
  );
  const routerHost = useRouterHost(fleet);
  const routerView = useMemo(
    () =>
      fleetRouterView(
        fleet.devices.map((d) => ({
          id: d.info.id || "local",
          key: d.key,
          name: d.info.name,
          self: d.key === LOCAL_DEVICE,
          online: d.key === LOCAL_DEVICE ? true : !isReadOnly(d.status),
          state: d.state,
        })),
      ),
    [fleet.devices],
  );
  const routerWorking = !routerHost.resolving && routerHostStateOf(routerHost, fleet.devices).router.commands.some((c) => c.status === "planning");
  const routerSummary = useMemo(
    () => ({
      active: routerActive,
      pendingCount: routerView.pendingCount,
      working: routerWorking,
      onSelect: selectRouter,
    }),
    [routerActive, routerView.pendingCount, routerWorking, selectRouter],
  );
  const fleetHub = fleet.hub;
  const clientForDevice = useCallback((deviceKey: string) => fleetHub(deviceKey).client, [fleetHub]);
  const storeForDevice = useCallback<DeviceStoreLookup>(
    (deviceKey) => {
      const hub = fleetHub(deviceKey);
      return hub.key === deviceKey ? hub.store : null;
    },
    [fleetHub],
  );
  const openDeviceWorker = useCallback(
    (deviceKey: string, id: ConversationId) => {
      setPickedDevice(mobile ? deviceKey : null);
      navigate({ view: "worker", id, ...routeDeviceOf(deviceKey) });
    },
    [mobile, navigate],
  );
  const openDeviceConversation = useCallback(
    (deviceKey: string, id: ConversationId) => {
      select({ device: deviceKey, id });
    },
    [select],
  );
  const railInputs = useStableRailInputs(fleet.devices);
  const settingsComputers = useStableSettingsComputers(fleet.devices);
  const computerPms = useStableComputerPms(fleet.devices);
  const railComputers = useMemo(() => railComputersOf(railInputs, reminders.cardCounts), [railInputs, reminders.cardCounts]);
  const currentClient = useCallback((key: DeviceKey) => {
    const target = fleetHub(key);
    return target.key === key && target.state.phase !== "unauthorized" && devicesRef.current.some(d => d.key === key) ? target.client : null;
  }, [fleetHub]);
  const writableClient = useCallback((key: DeviceKey) => {
    const target = fleetHub(key);
    const device = devicesRef.current.find(d => d.key === key);
    return target.key === key && isDeviceWritable(device?.status, target.state) ? target.client : null;
  }, [fleetHub]);
  const pins = useDesktopPins(fleet, devicesRef, mobile, writableClient);
  const accountTarget = accountSettingsTarget(fleet.devices, fleet.managed);

  const shared = { navigate, replace, navigation, qc, fleet, route, local, routedDevice, current, hub, state };
  if (!shellReady) return { ...shared, content: null };

  const view = active ? state.conversations[active.id] : undefined;
  const reconnecting = remote ? current.status === "reconnecting" : state.connection === "reconnecting";
  const workerPmEntry = active;
  const look = active?.look ?? NO_LOOK;
  const listEntries = reuseEntryList(prevEntriesRef.current, state.phase === "ready" ? entries : EMPTY_ENTRIES);
  prevEntriesRef.current = listEntries;
  const newPmDevices = !creating ? EMPTY_NEW_PM_DEVICES : newPmDevicesOf(fleet.devices, fleetHub, writableClient, currentClient);
  return {
    ...shared,
    content: {
      accountTarget,
      active,
      activeId,
      autoFocusComposer: !mobile && !nav.repaired && route?.view !== "files",
      actions,
      awaitingCreated,
      unresolvedProject,
      look,
      clearFocus,
      clientForDevice,
      storeForDevice,
      created,
      creating,
      creationDevice,
      projectSearch,
      setProjectSearch,
      settingsDevice: nav.settings?.device ?? defaultSettingsDevice,
      settingsCapabilityScope: nav.settings?.capabilityScope,
      settingsComputers,
      computerPms,
      deviceSettings,
      drafts,
      focus,
      handleLoadOlder,
      keyOf,
      link,
      listEntries,
      newPmDevices,
      offline,
      openAsk,
      openDeviceConversation,
      openDeviceWorker,
      openManageProviders,
      openNewPm,
      openProfile,
      openSettings,
      openSettingsSection,
      openWorker,
      openWorkerConversation,
      profile,
      profileEntry,
      profilePage,
      quotaFetchable,
      railAsks,
      railWaiting,
      railAttention,
      railComputers,
      railGraphs,
      railOpen,
      railClosed,
      railProjectId,
      railWorkers,
      reconnecting,
      refreshFleet,
      reminders,
      routerActive,
      routerCard,
      routerHost,
      routerSummary,
      routerView,
      select,
      selectComputer,
      send,
      setCreating,
      sidebarActive,
      sidebarActiveRef,
      staging,
      pins, togglePin: pins.togglePin,
      toggleRail,
      workTab,
      setWorkTab,
      view,
      workerLine,
      workerLoading: missingWorker !== null && (lookupStatus === "loading" || lookupStatus === undefined),
      workerLookupFailed: missingWorker !== null && lookupStatus === "error",
      retryWorkerLookup,
      workerPmEntry,
      workerView,
      ensureWorkers,
      firstRunCheck: shouldCheckFirstRunProviders ? { client: localClientRef, onDone: markProvidersGuided } : null,
    },
  };
}
