import { createContext, useContext, useId, useLayoutEffect, useMemo, useReducer, useRef, useState } from "react";
import type { KeyboardEvent } from "react";
import { MESSAGE_PAGE_SIZE } from "../../../../shared/index.ts";
import type { Message } from "../../../../shared/index.ts";
import { activityBounds, measureActivity, observeActivityEntry } from "../../../activity-scroll.ts";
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
  }) ?? rows.find((el) => el.getBoundingClientRect().bottom > top && el.getBoundingClientRect().top < bottom);
  if (row) reading.anchor = { id: Number(row.dataset.activity), offset: row.getBoundingClientRect().top - top };
  else delete reading.anchor;
}

function restore(area: HTMLElement, reading: Reading, running: boolean) {
  const anchor = reading.anchor;
  const row = anchor && area.querySelector(`[data-activity="${anchor.id}"]`);
  if (row && (!running || reading.held)) {
    const top = row.getBoundingClientRect().top;
    const heading = row.closest(".nc-step-work")?.previousElementSibling?.querySelector("button");
    const offset = anchor.offset ?? top - (heading?.getBoundingClientRect().top ?? top);
    area.scrollTop += top - area.getBoundingClientRect().top - offset;
  } else if (running) area.scrollTop = area.scrollHeight;
  remember(area, reading);
}

function hold(area: HTMLElement, reading: Reading, log: Log) {
  if (reading.held?.navigation === log.navigation.current) return;
  reading.held = { top: area.getBoundingClientRect().top, navigation: log.navigation.current, resume: log.following };
  log.setReadingActivity(area.id);
  log.disengage();
}

function release(reading: Reading, log: Log) {
  const held = reading.held;
  delete reading.held;
  if (held?.navigation !== log.navigation.current) return;
  log.setReadingActivity(null);
  if (held.resume) log.scrollToBottom();
}

const CLOSED = new Set<string>();

function activityPage(sections: readonly (readonly Message[])[], start: number, size: number) {
  let offset = 0;
  const page = new Map<readonly Message[], ReturnType<typeof lines>>();
  function lines(rows: readonly Message[]) {
    return rows.map((message) => ({ id: message.id, ...stepLineOf(message) }));
  }
  for (const rows of sections) {
    const from = Math.max(0, Math.min(rows.length - 1, start - offset));
    const to = Math.max(from + 1, start + size - offset);
    page.set(rows, lines(rows.slice(from, to)));
    offset += rows.length;
  }
  return page;
}

function useActivityWindow(reading: Reading | undefined, running: boolean, unassigned: readonly Message[], steps?: readonly ChecklistStepView[] | null) {
  const anchor = reading && (reading.held || !running) ? reading.anchor?.id : undefined;
  const owner = anchor === undefined ? undefined : steps?.find((step) => step.process.some((row) => row.id === anchor));
  const opened = reading?.groups ?? CLOSED;
  const groups = useMemo(() => owner && !opened.has(owner.item.id) ? new Set(opened).add(owner.item.id) : opened, [opened, owner]);
  const sections = useMemo(() => {
    if (!reading) return [];
    const lists = steps?.filter((step) => groups.has(step.item.id)).map((step) => step.process) ?? [];
    if (unassigned.length) lists.push(unassigned);
    return lists;
  }, [reading, groups, steps, unassigned]);
  const work = useMemo(() => sections.length === 1 ? sections[0]! : sections.flat(), [sections]);
  const [, recenter] = useReducer((n: number) => n + 1, 0);
  const index = anchor === undefined ? -1 : work.findIndex((row) => row.id === anchor);
  const center = index >= 0 ? index : running ? work.length : 0;
  // Reserve an edge row for each other open group so keyboard navigation can enter it directly.
  const size = ACTIVITY_WINDOW_SIZE - Math.max(0, sections.length - 1);
  const start = Math.max(0, Math.min(work.length - size, center - MESSAGE_PAGE_SIZE));
  const more = start + size < work.length;
  const page = useMemo(() => activityPage(sections, start, size), [sections, start, size]);
  const visible = (rows: readonly Message[]) => page.get(rows) ?? [];
  const toggleGroup = ({ item, process }: ChecklistStepView) => {
    const next = new Set(groups);
    const opening = !next.delete(item.id);
    if (opening) next.add(item.id);
    reading?.select(opening ? process[0]?.id : undefined);
    reading?.saveGroups(next);
    recenter();
  };
  const atEdge = (area: HTMLElement, up: boolean) => {
    if (up ? !start : !more) return false;
    const edge = work[up ? start : start + size - 1];
    const row = area.querySelector(`[data-activity="${edge?.id}"]`)?.getBoundingClientRect();
    const view = area.getBoundingClientRect();
    return row && (up ? row.top >= view.top - SCROLL_ROUNDING_PX : row.bottom <= view.bottom + SCROLL_ROUNDING_PX);
  };
  return { groups, toggleGroup, visible, start, more, recenter, page, atEdge };
}

export function useProcessReader(id: string, running: boolean, unassigned: readonly Message[], steps?: readonly ChecklistStepView[] | null) {
  const [expanded, toggle, reading] = useOpened(id);
  const log = useContext(ProcessLog);
  const disclosure = useContext(Disclosure);
  const controls = disclosure?.controls;
  const header = useRef<HTMLDivElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const { groups, toggleGroup, visible, start, more, recenter, page, atEdge } = useActivityWindow(reading, running, unassigned, steps);
  const previous = useRef(reading);
  const [revealTail, setRevealTail] = useState(false);
  const restored = useRef(0);
  const opening = useRef<{ navigation: symbol; top: number } | null>(null);
  const setReadingActivity = log?.setReadingActivity;
  const navigation = log?.navigation;
  useLayoutEffect(() => {
    if (!reading || !controls || !setReadingActivity || !navigation) return;
    if (reading.held?.navigation === navigation.current) setReadingActivity(controls);
    return () => setReadingActivity((current) => current === controls ? null : current);
  }, [reading, controls, setReadingActivity, navigation]);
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
    if (!running) reading.saveGroups(groups);
    const layout = () => {
      const held = reading.held;
      const reveal = revealTail || (!!reading.anchor && reading.anchor.offset === undefined);
      const top = measureActivity(area, outer, held?.navigation === log.navigation.current ? held.top : undefined, reveal);
      restore(area, reading, running);
      restored.current = area.scrollTop;
      log.fit();
      if (top !== undefined) {
        reading.align(top);
        outer.scrollTop += area.getBoundingClientRect().top - top;
      }
    };
    layout();
    if (!old && opening.current && !start && !scrollRange(area) && log.earlier?.key === id) log.earlier.load();
    const { top, bottom } = activityBounds(outer);
    if (!old && !log.following && opening.current) {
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
    const stop = observeActivityEntry(button, area, () => {
      if (reading.held) hold(area, reading, log);
    });
    return () => {
      sizes.disconnect();
      stop();
    };
  }, [reading, log, running, page, groups, start, id, revealTail]);

  function onScroll() {
    const area = panel.current;
    if (!area || !reading || !log || restored.current === area.scrollTop) return;
    const up = area.scrollTop < restored.current;
    restored.current = area.scrollTop;
    const heading = area.querySelector("button:focus-visible")?.getBoundingClientRect();
    const view = area.getBoundingClientRect();
    if (heading && heading.bottom > view.top && heading.top < view.bottom) {
      reading.select();
      return;
    }
    remember(area, reading);
    const top = area.scrollTop <= SCROLL_ROUNDING_PX;
    const bottom = scrollRange(area) - area.scrollTop <= SCROLL_ROUNDING_PX;
    if (!running) setRevealTail(bottom && !more && (reading.anchor?.offset ?? 0) < -SCROLL_ROUNDING_PX);
    if (bottom && !more && running) release(reading, log);
    else hold(area, reading, log);
    if (reading.anchor && atEdge(area, up)) recenter();
    else if (top && !start && !bottom && log.earlier?.key === id) log.earlier.load();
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
