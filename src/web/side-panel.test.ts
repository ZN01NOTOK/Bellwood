import { describe, expect, it } from "vitest";
import { activeSideChatDraftFor } from "./side-chat-draft.ts";
import { liveReturnSource, pmPlaceOf, workPanelOf, type WorkPanelReturnTarget } from "./side-panel.ts";

const TOKYO = "3f2b8c1e-4d5a-4b6c-9e7f-0a1b2c3d4e5f";

describe("workPanelOf", () => {
  it("shows the Worker for a worker route regardless of panel open state", () => {
    expect(workPanelOf({ route: { view: "worker", id: 30 }, open: false, tab: "active" })).toEqual({
      kind: "worker",
      workerId: 30,
    });
    expect(workPanelOf({ route: { view: "worker", id: 30 }, open: true, tab: "completed" })).toEqual({
      kind: "worker",
      workerId: 30,
    });
  });

  it("shows Info summary for a profile route and the page for an Info drill-down route", () => {
    expect(workPanelOf({ route: { view: "profile", pmId: 4 }, open: false, tab: "active" })).toEqual({
      kind: "info",
      pmId: 4,
      page: null,
    });
    expect(workPanelOf({ route: { view: "profile", pmId: 4, page: "memory" }, open: false, tab: "active" })).toEqual({
      kind: "info",
      pmId: 4,
      page: "memory",
    });
  });

  it("shows the remembered Active or Completed tab on a conversation route only when open", () => {
    expect(workPanelOf({ route: { view: "conversation", id: 2 }, open: true, tab: "active" })).toEqual({
      kind: "tab",
      tab: "active",
    });
    expect(workPanelOf({ route: { view: "conversation", id: 2 }, open: true, tab: "completed" })).toEqual({
      kind: "tab",
      tab: "completed",
    });
    expect(workPanelOf({ route: { view: "conversation", id: 2 }, open: false, tab: "active" })).toBeNull();
  });

  it("returns null for Router, settings, or an empty route", () => {
    expect(workPanelOf({ route: { view: "router" }, open: true, tab: "active" })).toBeNull();
    expect(workPanelOf({ route: { view: "settings" }, open: true, tab: "active" })).toBeNull();
    expect(workPanelOf({ route: null, open: true, tab: "active" })).toBeNull();
  });
});

describe("liveReturnSource", () => {
  const source = { deviceKey: "local", pmId: 2, pmConversationId: 2, page: "#/c/2" };
  const target: WorkPanelReturnTarget = { kind: "tab", tab: "active", source };

  it("returns the source when this visit was pushed from its page on the same computer", () => {
    expect(liveReturnSource(target, "local", "#/c/2")).toBe(source);
  });

  it("ignores the same conversation id reached on another computer", () => {
    expect(liveReturnSource(target, TOKYO, "#/c/2")).toBeNull();
  });

  it("ignores an origin left over from an earlier visit or a direct link", () => {
    expect(liveReturnSource(target, "local", "#/router")).toBeNull();
    expect(liveReturnSource(target, "local", undefined)).toBeNull();
  });

  it("ignores targets captured without a PM page", () => {
    expect(liveReturnSource({ kind: "tab", tab: "active" }, "local", "#/c/2")).toBeNull();
    expect(liveReturnSource(null, "local", "#/c/2")).toBeNull();
  });
});

describe("pmPlaceOf", () => {
  const at = { deviceKey: "local", pmId: 2, pmConversationId: 2, page: "#/c/2", archived: false };

  it("records an archived PM page as a return source but gives it no side chat scope", () => {
    const place = pmPlaceOf({ ...at, archived: true });
    expect(place.source).toEqual({ deviceKey: "local", pmId: 2, pmConversationId: 2, page: "#/c/2" });
    expect(place.scope).toBeNull();
    expect(activeSideChatDraftFor({ deviceKey: "local", pmId: 2, pmConversationId: 2, returnTarget: { kind: "tab", tab: "completed" } }, place.scope)).toBeNull();
  });

  it("gives an unarchived PM page both a return source and a side chat scope", () => {
    expect(pmPlaceOf(at)).toEqual({ source: { deviceKey: "local", pmId: 2, pmConversationId: 2, page: "#/c/2" }, scope: { deviceKey: "local", pmId: 2, pmConversationId: 2 } });
  });

  it("has neither without a PM, a conversation, or a page", () => {
    for (const missing of [{ pmId: undefined }, { pmConversationId: null }, { page: "" }]) {
      expect(pmPlaceOf({ ...at, ...missing })).toEqual({ source: null, scope: null });
    }
  });
});
