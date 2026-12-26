import { useReducer, useState } from "react";
import type { ReactNode } from "react";
import { normalizeHealthVendor, vendorLabel } from "../../../../shared/index.ts";
import type { ConversationId, HealthEntry } from "../../../../shared/index.ts";
import { useDeviceRead, useLiveRead } from "../../../data-view.ts";
import type { DeviceHub } from "../../../device-hub.ts";
import { isReadOnly } from "../../../devices.ts";
import type { DeviceKey } from "../../../devices.ts";
import { failingHealthForConversation } from "../../../selectors.ts";
import { PanelNotice } from "../../../ui/panel.tsx";
import { HeaderNotice } from "../../../ui/toast.tsx";
import type { NoticeItem } from "../../../ui/toast.tsx";
import { healthNotices } from "./project-health.ts";

interface Props {
  hub: Pick<DeviceHub, "key" | "dismissHealth">;
  computer: string;
  conversationId: ConversationId | null | undefined;
  openProviders: (device: DeviceKey) => void;
  pin?: NoticeItem | null;
  reference?: NoticeItem | null;
  reconnecting?: boolean;
  covered?: boolean;
  children: ReactNode;
}

type Attempt = "pending" | "failed";
type Page = NoticeItem & { topic: string };

function useDismissals(hub: Props["hub"]) {
  // A project filter can hide a live record. Only the hub and the record own its lifetime.
  const [devices] = useState(() => new WeakMap<Props["hub"], WeakMap<HealthEntry, Attempt>>());
  const [, refresh] = useReducer(n => n + 1, 0);
  const attempts = devices.get(hub);
  const dismiss = (targets: readonly HealthEntry[]) => {
    const current = devices.get(hub) ?? new WeakMap<HealthEntry, Attempt>();
    devices.set(hub, current);
    for (const entry of targets) {
      if (current.get(entry) === "pending") continue;
      current.set(entry, "pending");
      void hub.dismissHealth(entry).catch(() => {
        current.set(entry, "failed");
        refresh();
      });
    }
    refresh();
  };
  return { attempts, dismiss };
}

export function ProjectHealth(props: Props) {
  const { hub, computer, conversationId, openProviders, children, pin, covered = false, reconnecting } = props;
  const { key: device } = hub;
  const read = useDeviceRead(device);
  const entries = useLiveRead(device, state => state?.phase === "ready" && conversationId !== undefined
    ? failingHealthForConversation(state, conversationId) : undefined);
  const { attempts, dismiss: send } = useDismissals(hub);
  const items = healthNotices(entries ?? [], computer, attempts).map((notice): Page => {
    const first = notice.entries[0]!;
    const grouped = normalizeHealthVendor(first.module, first.vendor);
    const topic = grouped ? notice.fresh ? "new-providers" : "providers" : first.module;
    const failed = notice.entries.some(entry => attempts?.get(entry) === "failed");
    const targets = notice.entries.filter(entry => attempts?.get(entry) === (failed ? "failed" : undefined));
    const dismiss = () => {
      if (read.writable) send(targets);
    };
    const details = notice.entries.map(entry => grouped ? `${vendorLabel(entry.vendor!)}: ${entry.lastError}` : entry.lastError).join("\n");
    const action = failed ? { label: "Try again", onClick: dismiss }
      : notice.providers ? { label: "Open Settings", onClick: () => openProviders(device) } : undefined;
    return {
      topic, kind: "error", id: JSON.stringify([device, conversationId, notice.entries, read.writable, targets, failed]),
      ...(read.writable && action && { action }),
      ...(read.writable && !failed && { onDismiss: dismiss, dismissing: !targets.length }),
      children: (
        <span title={details} role="group" aria-label={details}>
          {failed ? `Couldn’t dismiss. ${notice.text}` : notice.text}
        </span>
      ),
    };
  });
  const offline = isReadOnly(read.status);

  if (pin?.kind === "error") items.unshift({ ...pin, topic: "pin" });
  const reference = props.reference;
  if (reference?.kind === "error") items.unshift({ ...reference, topic: "reference" });
  const pages = usePages(items, JSON.stringify([props.hub.key, props.conversationId]));
  const passing: NoticeItem | null = reference?.kind === "busy" ? reference : pin?.kind === "done" ? pin : reconnecting && !(offline && items.length)
    ? { id: "reconnecting", kind: "busy", children: "Reconnecting" } : null;
  const notice = passing || items.length ? (
    <HeaderNotice items={passing ? [passing] : items} pages={passing ? undefined : pages} side={covered} />
  ) : null;
  return <PanelNotice value={notice && { side: covered, notice }}>{children}</PanelNotice>;
}

function usePages(items: Page[], scope: string) {
  const [seen, setSeen] = useState({ scope, topic: "", index: 0, pin: "" });
  const pin = items[0]?.topic === "pin" || items[0]?.topic === "reference" ? items[0].id : "";
  const held = items.findIndex(item => item.topic === seen.topic);
  const index = scope !== seen.scope || (pin && pin !== seen.pin) ? 0
    : held >= 0 ? held : Math.max(0, Math.min(seen.index, items.length - 1));
  const topic = items[index]?.topic ?? "";
  if (scope !== seen.scope || topic !== seen.topic || index !== seen.index || pin !== seen.pin) {
    setSeen({ scope, topic, index, pin });
  }
  const onGo = (at: number) => setSeen({ scope, topic: items[at - 1]!.topic, index: at - 1, pin });
  return items.length > 1 ? { at: index + 1, of: items.length, onGo } : undefined;
}
