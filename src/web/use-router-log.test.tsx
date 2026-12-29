// @vitest-environment jsdom
import { renderHook } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { useShownCards } from "./use-router-log.ts";

afterEach(() => { document.body.replaceChildren(); });

const el = (id: string, size: Partial<Record<"offsetHeight" | "clientHeight", number>> = {}) => {
  const node = document.createElement("div");
  node.id = id;
  for (const [name, value] of Object.entries(size)) Object.defineProperty(node, name, { value });
  document.body.append(node);
  return node;
};

function setUp(listHeight: number, overlap = 0) {
  const show = vi.fn();
  const onShown = vi.fn();
  const log = { logRef: { current: el("log", { clientHeight: 500 + overlap }) }, show };
  log.logRef.current.style.paddingBottom = `${overlap}px`;
  const list = { current: el("list", { offsetHeight: listHeight }) };
  const view = renderHook(({ wanted, listed }: { wanted: string | null; listed: boolean }) =>
    useShownCards(log, list, { hasCards: true, wanted, partOf: () => (listed ? "billing" : null), onShown }), { initialProps: { wanted: null as string | null, listed: false } });
  return { ...view, show, onShown, list: list.current };
}

it.each([300, 500, 501, 510, 900])("opens at the first card only when a %ipx list exceeds the 500px above the composer", (height) => {
  const { show, list, rerender } = setUp(height, 26);
  rerender({ wanted: null, listed: true });
  expect(show.mock.calls).toEqual(height > 500 ? [[list]] : []);
});

it("goes to the card of a notification once it is listed, and says so once", () => {
  const { show, onShown, rerender } = setUp(300);
  const billing = el("billing");
  rerender({ wanted: "card", listed: false });
  expect(onShown).not.toHaveBeenCalled();
  rerender({ wanted: "card", listed: true });
  rerender({ wanted: "card", listed: true });
  expect(show.mock.calls).toEqual([[billing]]);
  expect(onShown).toHaveBeenCalledOnce();
});
