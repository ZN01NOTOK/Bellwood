import { createContext, useContext, useMemo, type ReactNode } from "react";
import type { ShellContent } from "./components/WorkPanelShell.tsx";

export interface ChatHostValue extends Pick<ShellContent, "drafts" | "staging" | "send" | "actions"> {
  readonly loadOlder: ShellContent["handleLoadOlder"];
}

const ChatHostContext = createContext<ChatHostValue | null>(null);

/** Hands the one set of drafts, files and commands to every conversation of the new desktop. It stays mounted while Settings is open. */
export function ChatHost({ content, children }: { content: ShellContent; children: ReactNode }) {
  const { drafts, staging, send, actions, handleLoadOlder: loadOlder } = content;
  const value = useMemo(() => ({ drafts, staging, send, actions, loadOlder }), [drafts, staging, send, actions, loadOlder]);
  return <ChatHostContext value={value}>{children}</ChatHostContext>;
}

export function useChatHost(): ChatHostValue {
  const host = useContext(ChatHostContext);
  if (host === null) throw new Error("useChatHost needs a ChatHost above it");
  return host;
}
