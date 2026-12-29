import { createContext, useContext, useId, useLayoutEffect, useMemo, useReducer, useRef, useState } from "react";
import type { KeyboardEvent } from "react";
import { MESSAGE_PAGE_SIZE } from "../../../../shared/index.ts";
import type { Message } from "../../../../shared/index.ts";
import { measureActivity } from "../../../activity-scroll.ts";
import { ACTIVITY_WINDOW_SIZE, SCROLL_ROUNDING_PX } from "../../../limits.ts";
import { scrollRange } from "../../../scroll-ends.ts";
import type { ChecklistStepView } from "../../../turn-progress.ts";
import type { useMessageLog } from "../../../useMessageLog.ts";
import { useOpened } from "./chat-acts.ts";
import type { Reading } from "./chat-acts.ts";
import { stepLineOf } from "./steps.ts";

type Log = Pick<ReturnType<typeof useMessageLog>, "fit" | "following" | "disengage" | "navigation" | "scrollToBottom" | "setReadingActivity">;
export const ProcessLog = createContext<(Log & { earlier: { key: string; load: () => void } | null }) | null>(null);

export function useDisclosure() {
  const controls = useId();
  const focus = useRef<"button" | "region" | null>(null);
  return useMemo(() => {
    return {
      controls,
      capture(button: Element | null | undefined, region: Element | null) {
        focus.current = document.activeElement === button ? "button" : document.activeElement === region ? "region" : null;
      },
      restore(button: HTMLElement | null | undefined, region: HTMLElement | null) {
        if (focus.current && document.activeElement === document.body) {
          (focus.current === "button" ? button : region)?.focus({ preventScroll: true });
        }
        focus.current = null;
      },
    };
  }, [controls]);
}

export const Disclosure = createContext<ReturnType<typeof useDisclosure> | null>(null);

function remember(area: HTMLElement, reading: Reading) {
  const { top, bottom } = area.getBoundingClientRect();
  const rows = [...area.querySelectorAll<HTMLElement>("[data-activity]")];
  const row = rows.find((el) => {
    const box = el.getBoundingClientRect();
    return box.top >= top - SCROLL_ROUNDING_PX && box.bottom <= bottom + SCROLL_ROUNDING_PX;
  }) ?? rows.find((el) => el.getBoundingClientRect().bottom > top);
  if (row) reading.anchor = { id: Number(row.dataset.activity), offset: row.getBoundingClientRect().top - top };
}

function restore(area: HTMLElement, reading: Reading, running: boolean) {
  const anchor = reading.anchor;
  const row = anchor && area.querySelector(`[data-activity="${anchor.id}"]`);
  if (row && (!running || reading.held)) area.scrollTop += row.getBoundingClientRect().top - area.getBoundingClientRect().top - anchor.offset;
  else if (running) area.scrollTop = area.scrollHeight;
  remember(area, reading);
}

function hold(area: HTMLElement, reading: Reading, log: Log) {
  if (reading.held?.navigation === log.navigation.current) return;
  reading.held = { top: area.getBoundingClientRect().top, navigation: log.navigation.current, resume: log.following };
  log.setReadingActivity(reading);
  log.disengage();
}

function release(reading: Reading, log: Log) {
  const held = reading.held;
  delete reading.held;
  if (held) log.setReadingActivity((current) => current === reading ? null : current);
  if (held?.resume && held.navigation === log.navigation.current) log.scrollToBottom();
}

function useActivityWindow(reading: Reading | undefined, running: boolean, unassigned: readonly Message[], steps?: readonly ChecklistStepView[] | null) {
  const expanded = !!reading;
  const [groups, setGroups] = useState(() => {
    if (reading?.groups) return reading.groups;
    const group = reading?.running && steps?.find((step) => step.process.some((row) => row.id === reading.anchor?.id));
    return new Set(group ? [group.item.id] : []);
  });
  const work = useMemo(() => !steps || !expanded ? unassigned : [...steps.flatMap((step) => groups.has(step.item.id) ? step.process : []), ...unassigned], [steps, expanded, groups, unassigned]);
  const [, recenter] = useReducer((n: number) => n + 1, 0);
  const index = reading?.anchor && (reading.held || !running) ? work.findIndex((row) => row.id === reading.anchor?.id) : -1;
  const center = index >= 0 ? index : running ? work.length : 0;
  const start = Math.max(0, Math.min(work.length - ACTIVITY_WINDOW_SIZE, center - MESSAGE_PAGE_SIZE));
  const page = useMemo(() => {
    if (!expanded) return [];
    return work.slice(start, start + ACTIVITY_WINDOW_SIZE).map((message) => ({ id: message.id, ...stepLineOf(message) }));
  }, [work, start, expanded]);
  const visible = (rows: readonly Message[]) => {
    if (rows === work) return page;
    const ids = new Set(rows.map((row) => row.id));
    return page.filter((row) => ids.has(row.id));
  };
  const toggleGroup = (key: string) => {
    const next = new Set(groups);
    if (!next.delete(key)) next.add(key);
    setGroups(next);
  };
  return { groups, toggleGroup, visible, start, more: start + ACTIVITY_WINDOW_SIZE < work.length, recenter, page };
}

export function useProcessReader(id: string, running: boolean, unassigned: readonly Message[], steps?: readonly ChecklistStepView[] | null) {
  const [expanded, toggle, reading] = useOpened(id);
  const log = useContext(ProcessLog);
  const disclosure = useContext(Disclosure);
  const controls = disclosure?.controls;
  const header = useRef<HTMLDivElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const { groups, toggleGroup, visible, start, more, recenter, page } = useActivityWindow(reading, running, unassigned, steps);
  const previous = useRef(reading);
  const restored = useRef(0);
  const opening = useRef<{ navigation: number; top: number } | null>(null);
  const setReadingActivity = log?.setReadingActivity;
  const navigation = log?.navigation;
  useLayoutEffect(() => {
    if (!reading || !setReadingActivity || !navigation) return;
    if (reading.held?.navigation === navigation.current) setReadingActivity(reading);
    return () => setReadingActivity((current) => current === reading ? null : current);
  }, [reading, setReadingActivity, navigation]);
  function onToggle() {
    const button = header.current?.querySelector("button");
    if (!expanded && button && log) opening.current = { navigation: log.navigation.current, top: button.getBoundingClientRect().top };
    toggle();
  }
  useLayoutEffect(() => {
    if (!disclosure) return;
    const line = header.current;
    const area = panel.current;
    if (!running) return disclosure.restore(line?.querySelector("button"), area);
    return () => disclosure.capture(line?.querySelector("button"), area);
  }, [running, disclosure, expanded]);
  useLayoutEffect(() => {
    const old = previous.current;
    previous.current = reading;
    const area = panel.current;
    const button = header.current?.querySelector("button");
    const outer = button?.closest<HTMLElement>('[role="log"]');
    if (!reading || !area || !outer || !button || !log) {
      if (old && log) {
        log.fit();
        if (running || !button?.matches(":focus")) release(old, log);
        const before = opening.current;
        if (before && button && outer && before.navigation === log.navigation.current && !log.following) {
          outer.scrollTop += button.getBoundingClientRect().top - before.top;
        }
        opening.current = null;
      }
      return;
    }
    reading.update(running, groups);
    const layout = () => {
      measureActivity(area, outer);
      restore(area, reading, running);
      restored.current = area.scrollTop;
      log.fit();
      const held = reading.held;
      if (held && held.navigation === log.navigation.current) outer.scrollTop += area.getBoundingClientRect().top - held.top;
    };
    layout();
    if (!old && opening.current && !start && !scrollRange(area) && log.earlier?.key === id) log.earlier.load();
    const top = outer.getBoundingClientRect().top + parseFloat(getComputedStyle(outer.firstElementChild!).paddingTop);
    if (!old && !log.following && opening.current) {
      const bottom = outer.getBoundingClientRect().bottom - parseFloat(getComputedStyle(outer.firstElementChild!).paddingBottom);
      outer.scrollTop += Math.max(0, area.getBoundingClientRect().bottom - bottom);
    }
    const engaged = button.matches(":focus") || area.matches(":focus");
    if (!old && engaged && button.getBoundingClientRect().top < top) {
      hold(area, reading, log);
      outer.scrollTop += button.getBoundingClientRect().top - top;
      reading.align(area.getBoundingClientRect().top);
    }
    const sizes = new ResizeObserver(layout);
    sizes.observe(outer);
    sizes.observe(area.closest(".nc-parts")!);
    return () => sizes.disconnect();
  }, [reading, log, running, page, groups, start, id]);

  function onScroll() {
    const area = panel.current;
    if (!area || !reading || !log || restored.current === area.scrollTop) return;
    restored.current = area.scrollTop;
    remember(area, reading);
    const top = area.scrollTop <= SCROLL_ROUNDING_PX;
    const bottom = scrollRange(area) - area.scrollTop <= SCROLL_ROUNDING_PX;
    if (bottom && !more && running) release(reading, log);
    else hold(area, reading, log);
    if ((top && start) || (bottom && more)) recenter();
    else if (top && !bottom && log.earlier?.key === id) log.earlier.load();
  }

  function onKeyDown(event: KeyboardEvent) {
    const area = panel.current;
    if (area && event.target === area && !event.altKey && !event.ctrlKey && !event.metaKey) {
      const up = ["Home", "PageUp", "ArrowUp"].includes(event.key) || (event.key === " " && event.shiftKey);
      const down = ["End", "PageDown", "ArrowDown"].includes(event.key) || (event.key === " " && !event.shiftKey);
      if (up && area.scrollTop <= 0 && !start && log?.earlier?.key === id) log.earlier.load();
      if ((up && area.scrollTop <= 0) || (down && area.scrollTop >= scrollRange(area))) event.preventDefault();
    }
    if (event.key !== "Escape" || !expanded) return;
    event.stopPropagation();
    event.preventDefault();
    header.current?.querySelector("button")?.focus({ preventScroll: true });
    toggle();
  }

  return {
    header, expanded, groups, toggleGroup, visible,
    controls, toggle: onToggle, panel, onScroll,
    onKeyDown,
  };
}
