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
  it("keeps every column at full width and folds the project list behind its toggle when the panel opens at chat-panel width", () => {
    expect(desktopPanePresentationOf("all-columns", true)).toEqual({
      showListColumn: true,
      showListToggle: false,
      showChatColumn: true,
      workPanelLayout: "side",
    });
    expect(desktopPanePresentationOf("chat-panel", true)).toEqual({
      showListColumn: false,
      showListToggle: true,
      showChatColumn: true,
      workPanelLayout: "side",
    });
  });
});
