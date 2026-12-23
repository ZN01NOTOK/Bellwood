import { createContext, useContext } from "react";
import { createStore, useStore } from "zustand";
import type { StoreApi } from "zustand";
import type { ConversationId, MessageId } from "../../../../shared/index.ts";
import { LOCAL_DEVICE } from "../../../devices.ts";
import type { DeviceKey } from "../../../devices.ts";
import type { ChatFile } from "./files.ts";

interface Opened {
  readonly keys: ReadonlySet<string>;
}

/** What the reader opened in one conversation. It outlives the rows, which leave the page while they are out of view. */
export type OpenedStore = StoreApi<Opened>;

export const createOpened = (): OpenedStore => createStore(() => ({ keys: new Set<string>() }));

export interface ChatActs {
  readonly device: DeviceKey;
  readonly opened: OpenedStore;
  readonly onPicture?: (source: MessageId | string, file: ChatFile) => void;
  /** Left out where a Worker has no place to open. Its row is then only shown. */
  readonly onOpenWorker?: ((id: ConversationId) => void) | undefined;
  /** Left out where the app has no place for files. They then open in a new tab. */
  readonly onOpenFile?: ((file: ChatFile) => void) | undefined;
}

export const ChatActsContext = createContext<ChatActs>({ device: LOCAL_DEVICE, opened: createOpened() });

export const useChatActs = (): ChatActs => useContext(ChatActsContext);

export function useOpened(key: string): readonly [boolean, () => void] {
  const { opened } = useChatActs();
  const isOpen = useStore(opened, ({ keys }) => keys.has(key));
  const toggle = () =>
    opened.setState(({ keys }) => {
      const next = new Set(keys);
      if (!next.delete(key)) next.add(key);
      return { keys: next };
    });
  return [isOpen, toggle];
}
