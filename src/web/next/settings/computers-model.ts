import { useState } from "react";
import type { AccountStatusView, MeshApprovalView } from "../../../shared/index.ts";
import { isReadOnly, placeholderSelf } from "../../devices.ts";
import type { DeviceKey, DeviceView } from "../../devices.ts";
import { errorLine } from "../../format.ts";
import { invalidateAccount, useHubQueryClient } from "../../query-client.ts";
import type { RelayDraftApi } from "../../settings-drafts.ts";
import { useAccount, useDeviceRemove } from "../../settings-model.ts";
import type { DeviceSettings } from "../../settings-model.ts";

type AccountAct =
  | { readonly kind: "sign-in" | "cancel" | "sign-out" }
  | { readonly kind: "verify" | "match" | "reject"; readonly approval: MeshApprovalView };

type Asked = { readonly kind: "sign-out" } | { readonly kind: "remove"; readonly key: DeviceKey };

/** The one sentence under the header of the page. */
interface Notice {
  readonly id: string;
  readonly text: string;
  /** Left out when there is nothing to send again. */
  readonly retry?: () => void;
  readonly retrying: boolean;
  readonly dismiss: () => void;
}

export interface Computers {
  /** Null until the account has been read once. */
  readonly status: AccountStatusView | null;
  readonly loading: boolean;
  /** This computer is out of reach, so nothing here can be changed. */
  readonly locked: boolean;
  /** Which request of the account is on its way. */
  readonly busy: string | null;
  readonly notice: Notice | null;
  /** Why the relay that is shown did not sign in. */
  readonly relayError: string | null;
  readonly asksSignOut: boolean;
  /** The computer whose row asks whether to remove it. */
  readonly asksRemove: DeviceKey | null;
  readonly removing: boolean;
  readonly act: (act: AccountAct) => void;
  readonly closeRelay: () => void;
  readonly ask: (asked: Asked) => void;
  readonly keep: () => void;
  readonly remove: () => void;
}

const NO_DEVICES: readonly DeviceView[] = [];
const NOBODY = { info: placeholderSelf("") };

const approvalsOf = (status: AccountStatusView | null): readonly MeshApprovalView[] =>
  status?.state === "signed_in" ? status.approvals : status?.state === "awaiting_approval" && status.approval !== null ? [status.approval] : [];

/** Whether what an act was about is still there. If not, nobody needs to hear that it failed. */
function isOpen(act: AccountAct, status: AccountStatusView | null): boolean {
  switch (act.kind) {
    case "sign-in": return status?.state === "signed_out";
    case "cancel": return status?.state === "signing_in";
    case "sign-out": return status?.state === "signed_in" || status?.state === "awaiting_approval";
    default: return approvalsOf(status).some(({ requestId }) => requestId === act.approval.requestId);
  }
}

function failed(act: AccountAct): string {
  switch (act.kind) {
    case "sign-in": return "Couldn’t sign in";
    case "cancel": return "Couldn’t cancel the sign-in";
    case "sign-out": return "Couldn’t sign out";
    case "verify": return `Couldn’t verify ${act.approval.device.name}`;
    default: return `Couldn’t answer ${act.approval.device.name}`;
  }
}

/** What the page has to say without having been asked. */
function newsOf(status: AccountStatusView | null, isUnread: boolean, devices: readonly DeviceView[]): Pick<Notice, "id" | "text"> | null {
  if (isUnread) return { id: "account", text: "Couldn’t load your account" };
  if (status?.state === "signed_out" && status.lastError !== null) return { id: `ended:${status.lastError}`, text: status.lastError };
  const isCutOff = status?.state === "signed_in" && status.relay === "unreachable" && !devices.some(({ info, status: link }) => !info.self && link === "online");
  return isCutOff ? { id: "relay", text: "Can’t see your other computers right now" } : null;
}

/** The account and the computers behind the page. The window holds it, so what was sent goes on, and tells how it ended, while another page is open. */
export function useComputers({ settings, open, shown, relayDraft }: {
  /** Null when this computer does not link others. */
  settings: DeviceSettings | null;
  open: boolean;
  /** The page is on the screen. */
  shown: boolean;
  relayDraft: RelayDraftApi;
}): Computers {
  const qc = useHubQueryClient();
  const devices = settings?.devices ?? NO_DEVICES;
  const account = useAccount({ enabled: open && settings !== null });
  const { status, busy, loadError } = account;
  const [last, setLast] = useState<AccountAct | null>(null);
  const [asked, setAsked] = useState<Asked | null>(null);
  const [reloading, setReloading] = useState(false);
  const [dismissed, setDismissed] = useState<string | null>(null);

  const target = asked?.kind === "remove" ? devices.find(({ key, info }) => key === asked.key && !info.self) : undefined;
  const { busy: removing, error: removeError, remove: sendRemove, clearError } = useDeviceRemove(target ?? NOBODY, settings?.onChanged);
  // A question does not wait for the page to come back, but what was already answered does.
  if (!shown && asked !== null && !removing && removeError === null) setAsked(null);

  const act = (next: AccountAct) => {
    if (busy !== null) return;
    setLast(next);
    if (!removing) {
      setAsked(null);
      clearError();
    }
    const url = relayDraft.open ? relayDraft.url.trim() : "";
    switch (next.kind) {
      case "sign-in": return void account.signIn(url === "" ? undefined : url).then((ok) => { if (ok) relayDraft.reset(); });
      case "cancel": return void account.cancelSignIn();
      case "sign-out": return void account.signOut();
      case "verify": return void account.beginApproval(next.approval.requestId);
      default: return void account.answerApproval(next.approval.requestId, next.kind === "match");
    }
  };
  const remove = () => {
    if (target === undefined) return;
    void sendRemove().then((ok) => { if (ok) setAsked(null); });
  };
  const reload = async () => {
    if (reloading) return;
    setReloading(true);
    settings?.onChanged();
    await invalidateAccount(qc);
    setReloading(false);
  };

  const isUnread = status === null && (loadError !== null || reloading);
  const news = newsOf(status, isUnread, devices);
  if (dismissed !== null && dismissed !== news?.id) setDismissed(null);

  const failure = last !== null && account.error !== null && isOpen(last, status) ? { act: last, text: `${failed(last)}: ${errorLine(account.error)}` } : null;
  const relayError = failure !== null && failure.act.kind === "sign-in" && relayDraft.open ? failure.text : null;
  const noticeOf = (): Notice | null => {
    if (target !== undefined && removeError !== null) {
      return {
        id: `remove:${target.key}`,
        text: `Couldn’t remove ${target.info.name}: ${errorLine(removeError)}`,
        retry: remove,
        retrying: removing,
        dismiss: () => {
          clearError();
          setAsked(null);
        },
      };
    }
    if (failure !== null && relayError === null) return { id: failure.act.kind, text: failure.text, retry: () => act(failure.act), retrying: false, dismiss: () => setLast(null) };
    if (news === null || news.id === dismissed) return null;
    return { ...news, ...(status?.state === "signed_out" ? {} : { retry: () => void reload() }), retrying: reloading, dismiss: () => setDismissed(news.id) };
  };

  return {
    status,
    loading: status === null && !isUnread,
    locked: devices.some(({ info, status: link }) => info.self && isReadOnly(link)),
    busy,
    notice: noticeOf(),
    relayError,
    asksSignOut: asked?.kind === "sign-out" || busy === "logout",
    asksRemove: target !== undefined && removeError === null ? target.key : null,
    removing,
    act,
    closeRelay: () => {
      relayDraft.setOpen(false);
      if (relayError !== null) setLast(null);
    },
    ask: (next) => {
      if (removing) return;
      clearError();
      setAsked(next);
    },
    keep: () => setAsked(null),
    remove,
  };
}
