import { expect, it } from "vitest";
import { measureActivity } from "./activity-scroll.ts";

it.each([0, 26])("keeps activity above a composer overlapping the scrollport by %i px", (overlap) => {
  const log = document.createElement("div");
  const column = document.createElement("div");
  const area = document.createElement("div");
  log.style.paddingBottom = `${overlap}px`;
  log.append(column);
  column.append(area);
  column.style.padding = "20px 0 14px";
  area.style.lineHeight = "25px";
  log.getBoundingClientRect = () => DOMRect.fromRect({ y: 6, height: 287 + overlap });
  Object.defineProperty(log, "clientHeight", { value: 287 + overlap });
  Object.defineProperty(area, "clientHeight", { get: () => Math.round(parseFloat(area.style.maxHeight)) });
  const held = 218;
  const top = measureActivity(area, log, held);
  expect(held + area.clientHeight).toBeLessThanOrEqual(279);
  expect(top).toBe(held);
  const end = measureActivity(area, log, held, true);
  expect(end! + area.clientHeight).toBeLessThanOrEqual(279);
  expect(area.clientHeight).toBeGreaterThanOrEqual(2 * 25);
});
