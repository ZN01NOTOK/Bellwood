import { expect, it } from "vitest";

it("lets browser fixtures subscribe to the fake ledger stream", async () => {
  const { FakeLedger } = await import("../daemon/ui-server/fake-ledger.ts");
  const { streams } = new FakeLedger();
  const received: string[] = [];
  const off = streams.subscribe((event) => received.push(event.delta ?? ""));
  streams.push({ conversationId: 1, sessionId: 1, delta: "draft" });
  expect(received).toEqual(["draft"]);
  off();
  streams.close();
});
