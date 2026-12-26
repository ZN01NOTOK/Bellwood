import { afterEach, describe, expect, it } from "vitest";
import { desktopPanePresentationOf, readRootRemPx } from "./shell-layout.ts";
import { applyUiScale, UI_SCALE_ROOT_PX, UI_SCALES } from "./ui-scale.ts";

describe("readRootRemPx", () => {
  afterEach(() => {
    delete document.documentElement.dataset.uiScale;
  });

  it("maps each scale to its root size, and an unset scale to Default, where jsdom skips styles.css", () => {
    expect(readRootRemPx()).toBe(16);
    for (const scale of UI_SCALES) {
      applyUiScale(scale);
      expect(readRootRemPx()).toBe(UI_SCALE_ROOT_PX[scale]);
    }
  });
});

describe("desktopPanePresentationOf", () => {
  it.each([
    ["all-columns", false, true, true],
    ["all-columns", true, true, true],
    ["chat-panel", false, true, true],
    ["chat-panel", true, false, true],
    ["compact", false, false, true],
    ["compact", true, false, false],
  ] as const)("%s with panel open=%s shows list=%s and chat=%s", (fit, open, showListColumn, showChatColumn) => {
    expect(desktopPanePresentationOf(fit, open)).toEqual({ showListColumn, showChatColumn });
  });
});
