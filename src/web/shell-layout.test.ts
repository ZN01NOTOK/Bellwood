import { afterEach, describe, expect, it } from "vitest";
import { desktopPanePresentationOf, readRootRemPx } from "./shell-layout.ts";
import { applyUiScale, UI_SCALE_ROOT_PX, UI_SCALES } from "./ui-scale.ts";

describe("readRootRemPx", () => {
  afterEach(() => {
    delete document.documentElement.dataset.uiScale;
  });

  it("maps each scale to its root size, and an unset scale to Default, where jsdom skips styles.css", () => {
    expect(readRootRemPx()).toBe(17.5);
    for (const scale of UI_SCALES) {
      applyUiScale(scale);
      expect(readRootRemPx()).toBe(UI_SCALE_ROOT_PX[scale]);
    }
  });
});

describe("desktopPanePresentationOf", () => {
  it("collapses the project list behind its toggle while keeping live conversation beside an expanded task graph", () => {
    expect(desktopPanePresentationOf("all-columns", true, false)).toEqual({
      showListColumn: true,
      showListToggle: false,
      showChatColumn: true,
      workPanelLayout: "side",
    });
    expect(desktopPanePresentationOf("all-columns", true, true)).toEqual({
      showListColumn: false,
      showListToggle: true,
      showChatColumn: true,
      workPanelLayout: "side",
    });
    expect(desktopPanePresentationOf("chat-panel", true, true)).toEqual({
      showListColumn: false,
      showListToggle: true,
      showChatColumn: true,
      workPanelLayout: "side",
    });
  });
});
