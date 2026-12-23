import { createContext, useContext, useMemo, type ReactNode } from "react";
import type { ShellContent } from "./components/WorkPanelShell.tsx";
import type { DeviceHub } from "./device-hub.ts";
import type { LiveStreamStore } from "./stream-store.ts";

type BoxCommands = Pick<DeviceHub, "stop" | "rewind" | "retrySend">;

export interface ChatHostValue extends Pick<ShellContent, "drafts" | "staging" | "send" | "actions" | "openManageProviders">, BoxCommands {
  readonly loadOlder: ShellContent["handleLoadOlder"];
  readonly streams: LiveStreamStore;
  /** The name of the computer that the commands go to. */
  readonly computer: string;
}

const ChatHostContext = createContext<ChatHostValue | null>(null);

/** Hands the one set of drafts, files and commands to every conversation of the new desktop. It stays mounted while Settings is open. */
export function ChatHost({ content, streams, hub, computer, children }: { content: ShellContent; streams: LiveStreamStore; hub: BoxCommands; computer: string; children: ReactNode }) {
  const { drafts, staging, send, actions, openManageProviders, handleLoadOlder: loadOlder } = content;
  const { stop, rewind, retrySend } = hub;
  const value = useMemo(
    () => ({ drafts, staging, send, actions, openManageProviders, loadOlder, streams, stop, rewind, retrySend, computer }),
    [drafts, staging, send, actions, openManageProviders, loadOlder, streams, stop, rewind, retrySend, computer],
  );
  return <ChatHostContext value={value}>{children}</ChatHostContext>;
}

export function useChatHost(): ChatHostValue {
  const host = useContext(ChatHostContext);
  if (host === null) throw new Error("useChatHost needs a ChatHost above it");
  return host;
}
