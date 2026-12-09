import { render } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import type { Message } from "../shared/index.ts";
import { defaultLookOf } from "../shared/slimes.ts";
import { MessageList } from "./components/MessageList.tsx";
import { displayText, type AgentIdentity, type MessageActions } from "./components/Messages.tsx";
import { groupMessages, listConversations, previewText } from "./selectors.ts";
import { initialState, type HubState } from "./state.ts";
import { makeConversation, makeMessage, makePm, makeToolMessage, makeUserMessage } from "./test-utils.ts";

const pm: AgentIdentity = { name: "毕业设计", look: defaultLookOf(1) };
const actions: MessageActions = {
  retry: {},
  onOpenWorker: () => {},
  onRetryMessage: () => {},
  onRevertPersona: () => Promise.resolve(),
};

describe("legacy blank and NUL agent messages in web rendering", () => {
  it("hides legacy blank/NUL-only agent bubbles between tool calls and cleans embedded NUL in normal text", () => {
    const messages: Message[] = [
      makeUserMessage({ id: 1, text: "帮我看看" }),
      makeToolMessage({ id: 2, text: "Read: a.ts" }),
      makeMessage({ id: 349728, text: "\n\x00\n\x00\n" }),
      makeToolMessage({ id: 349729, text: "Read: b.ts" }),
      makeMessage({ id: 349755, text: "\n\n\n \n \n" }),
      makeToolMessage({ id: 349756, text: "Read: c.ts" }),
      makeMessage({ id: 349830, text: "\n \n \n" }),
      makeMessage({ id: 349831, text: "正常\x00回复\n\t代码缩进" }),
    ];

    const grouped = groupMessages(messages);
    const turn = grouped.items.find((item) => item.kind === "turn");
    expect(turn?.kind).toBe("turn");
    if (turn?.kind === "turn") {
      expect(turn.parts.map((m) => m.id)).toEqual([349831]);
    }

    const { container } = render(
      <MessageList
        messages={messages}
        pending={[]}
        agentOf={() => pm}
        hasMore={false}
        older={undefined}
        onLoadOlder={() => {}}
        onRetry={() => {}}
        actions={actions}
        status={null}
        statusAgent={pm}
      />,
    );

    const agentArticles = Array.from(container.querySelectorAll("article[data-side='left']"));
    expect(agentArticles).toHaveLength(1);
    expect(agentArticles[0]!.getAttribute("data-message-id")).toBe("349831");
    expect(container.textContent).toContain("正常回复");
    expect(container.textContent).not.toContain("\u0000");
    expect(container.textContent).not.toContain("\ufffd");
  });

  it("omits a turn entirely when it contains only legacy blank/NUL agent messages", () => {
    const messages: Message[] = [
      makeUserMessage({ id: 1, text: "ping" }),
      makeMessage({ id: 2, text: "\n\x00\n\x00\n" }),
      makeMessage({ id: 3, text: "\n \n \n" }),
    ];

    const grouped = groupMessages(messages);
    expect(grouped.items.map((item) => item.kind)).toEqual(["message"]);
  });

  it("skips trailing blank/NUL legacy messages in conversation list preview and cleans embedded NUL", () => {
    const state: HubState = {
      ...initialState,
      pms: [makePm({ id: 1, name: "毕业设计" })],
      conversations: {
        1: {
          conversation: makeConversation({ id: 1, pmId: 1, title: "毕业设计", createdAt: 1000 }),
          messages: [
            makeMessage({ id: 10, conversationId: 1, text: "真正\x00回复", createdAt: 2000 }),
            makeMessage({ id: 11, conversationId: 1, text: "\n\x00\n\x00\n", createdAt: 3000 }),
          ],
          turns: [],
          hasMore: false,
        },
      },
    };

    const entry = listConversations(state)[0]!;
    expect(entry.lastMessage?.id).toBe(10);
    expect(previewText(entry)).toBe("真正回复");
    expect(displayText("正常\x00文字\x07\n\t缩进")).toBe("正常文字\n\t缩进");
  });

  it("keeps legacy ask cards and sent-file messages even when text is empty", () => {
    const ask = makeMessage({
      id: 20,
      text: "",
      meta: { needsUser: true, options: ["继续", "停止"] },
    });
    const withFiles = makeMessage({
      id: 21,
      text: "",
      meta: {
        files: [{ href: "/tmp/a.png", path: "/tmp/a.png", id: "f1", name: "a.png", size: 10, mime: "image/png", status: "saved", mtime: 1 }],
      },
    });
    const grouped = groupMessages([ask, withFiles]);
    const turn = grouped.items.find((item) => item.kind === "turn");
    expect(turn?.kind).toBe("turn");
    if (turn?.kind === "turn") {
      expect(turn.parts.map((m) => m.id)).toEqual([20, 21]);
    }
  });
});
