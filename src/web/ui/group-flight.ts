import { UI_TARGET } from "../../shared/ui-target.ts";
import { motion } from "./tab-layout.ts";

const duration = UI_TARGET.motionMs.settle;
const easing = "cubic-bezier(.42,0,.58,1)";
const px = (n: number) => n + "px";

// Copy only the visible prefix above the pressed row, even in a long scrolled list.
function snapshot(body: HTMLElement, row: HTMLElement, { left, top }: DOMRect, bottom: number) {
  const cover = document.createElement("div");
  cover.className = "t-tab-cover";
  cover.inert = true;
  for (const section of body.children) {
    const rect = section.getBoundingClientRect();
    if (rect.top >= bottom) break;
    if (rect.bottom <= top) continue;
    for (const child of section.children) {
      const list = child.tagName === "UL" ? child.children : [child];
      let low = 0;
      let high = list.length;
      while (low < high) {
        const mid = (low + high) >>> 1;
        if (list[mid]!.getBoundingClientRect().bottom <= top) low = mid + 1;
        else high = mid;
      }
      for (let i = low; i < list.length; ++i) {
        const source = list[i]!;
        const box = source.getBoundingClientRect();
        if (box.top >= bottom || source.contains(row)) break;
        const copy = source.cloneNode(true) as HTMLElement;
        Object.assign(copy.style, { position: "absolute", margin: "0", top: px(box.top - top), left: px(box.left - left), width: px(box.width) });
        cover.append(copy);
      }
    }
  }
  cover.querySelectorAll("[id]").forEach(el => el.removeAttribute("id"));
  return cover;
}

function moveTitle(name: HTMLElement, label: string) {
  const title = label.replace(/ G\d+$/, "");
  const caption = name.textContent;
  if (caption === label) return;
  const suffix = caption.startsWith("…") ? caption.slice(1) : title;
  if (!title.endsWith(suffix)) return;
  const number = document.createElement("span");
  number.textContent = label.slice(title.length);
  name.replaceChildren(suffix, number);
  const options = { delay: duration * .32, duration: duration * .48, fill: "both", easing } as const;
  number.animate({ opacity: [1, 0] }, { ...options, delay: duration * .16, duration: duration * .24 });
  if (caption === title) return;
  const lead = document.createElement("span");
  const hidden = document.createElement("span");
  hidden.textContent = title.slice(0, title.length - suffix.length);
  lead.textContent = caption.slice(0, caption.length - suffix.length);
  name.prepend(lead, hidden);
  const [from, to] = [hidden.offsetWidth, lead.offsetWidth];
  lead.animate([{ width: "0px" }, { width: px(to) }], options);
  hidden.animate([{ width: px(from) }, { width: "0px" }], options);
}

export function capture(row: HTMLElement, returning: boolean) {
  const body = row.closest<HTMLElement>(".t-panel-body");
  if (!body || !motion()) return;
  const viewport = body.getBoundingClientRect();
  const start = row.getBoundingClientRect();
  const icon = row.querySelector(".t-slot")!;
  const text = row.querySelector(".t-row-name")!;
  const markBox = icon.getBoundingClientRect();
  const inset = markBox.left - start.left;
  const gap = text.getBoundingClientRect().left - markBox.right;
  const cover = snapshot(body, row, viewport, start.top);
  const label = text.textContent;
  const end = row.querySelector(".t-row-end")?.cloneNode(true);
  const mark = icon.cloneNode(true) as HTMLElement;
  return (target: HTMLElement) => {
    const finish = target.getBoundingClientRect();
    const head = target.closest<HTMLElement>(".t-tabs-head")!;
    const layer = document.createElement("div");
    layer.className = "t-tab-flight";
    layer.inert = true;
    layer.setAttribute("aria-hidden", "true");
    const flight = target.cloneNode(true) as HTMLElement;
    flight.className = "t-rising";
    delete flight.dataset.landing;
    delete flight.dataset.on;
    flight.querySelectorAll("[id]").forEach(el => el.removeAttribute("id"));
    const button = flight.querySelector<HTMLElement>('[role="tab"]')!;
    const name = button.querySelector<HTMLElement>(".t-tab-name")!;
    const next = button.querySelector<HTMLElement>(".t-slot")!;
    const close = flight.querySelector<HTMLElement>(".t-icon-button");
    button.insertBefore(mark, next);
    if (end) flight.append(end);
    Object.assign(cover.style, { top: px(viewport.top), left: px(viewport.left), width: px(viewport.width), height: px(viewport.height) });
    Object.assign(flight.style, { top: px(finish.top), left: px(finish.left), width: px(finish.width), height: px(finish.height) });
    layer.append(cover, flight);
    head.after(layer);
    target.dataset.landing = returning ? "returning" : "";
    const animate = (el: Element, frames: Keyframe[], begin = 0, until = 1) =>
      el.animate(frames, { duration: duration * (until - begin), delay: duration * begin, fill: "both", easing });
    const fade = (el: Element, a: number, b: number, begin: number, until: number) =>
      animate(el, [{ opacity: a }, { opacity: b }], begin, until);
    const lift = [{ top: px(start.top), height: px(start.height) }, { top: px(finish.top), height: px(finish.height) }];
    animate(flight, lift, 0, .88);
    const cropped = Math.max(0, viewport.top - start.top);
    if (cropped) animate(flight, [{ clipPath: "inset(" + px(cropped) + " 0 0)" }, { clipPath: "inset(0)" }], 0, .16);
    animate(flight, [{ left: px(start.left) }, { left: px(finish.left) }], .08, .72);
    animate(flight, [{ width: px(start.width), borderRadius: px(start.height / 2) }, { width: px(finish.width), borderRadius: "var(--t-radius-tab) var(--t-radius-tab) 0 0" }], .16, .96);
    animate(flight, [{ backgroundColor: "var(--t-hover)" }, { backgroundColor: "var(--t-base)" }], .42, .72);
    animate(button, [{ paddingLeft: px(inset), gap: px(gap), paddingRight: px(inset) }, {}], .16, .96);
    animate(cover, [{ clipPath: "inset(0 0 " + px(viewport.bottom - start.top) + " 0)" }, { clipPath: "inset(0 0 " + px(viewport.bottom - finish.top) + " 0)" }], 0, .88);
    const wipe = document.createElement("div");
    wipe.className = "t-tab-wipe";
    Object.assign(wipe.style, { left: px(viewport.left), width: px(viewport.width) });
    const reveal = document.createElement("div");
    reveal.style.clipPath = "inset(" + px(viewport.top) + " 0 0 " + px(viewport.left) + ")";
    reveal.style.height = "100%";
    reveal.append(wipe);
    layer.insertBefore(reveal, flight);
    animate(wipe, lift, 0, .88);
    fade(wipe, 1, 0, .55, .81);
    fade(mark, 1, 0, .36, .49);
    fade(next, 0, 1, .36, .49);
    moveTitle(name, label);
    if (end instanceof Element) fade(end, 1, 0, 0, .24);
    if (close) fade(close, 0, 1, .75, 1);
    const work = head.querySelector(".t-tab[data-fixed] .t-sheet");
    const landing = fade(target, returning ? 1 : 0, 0, .55, .72);
    const sink = work && fade(work, 1, 0, .4, .8);
    const timer = layer.animate([], duration);
    const finishFlight = () => {
      if (!layer.isConnected) return;
      sink?.cancel();
      landing.cancel();
      delete target.dataset.landing;
      layer.remove();
    };
    timer.onfinish = timer.oncancel = finishFlight;
    return (interrupt = false) => {
      if (!interrupt || !motion() || target.hasAttribute("data-on")) return finishFlight();
      if (!layer.isConnected) return;
      cover.remove();
      reveal.remove();
      sink?.cancel();
      if (target.inert) {
        fade(flight, 1, 0, 0, .2).onfinish = finishFlight;
      } else {
        for (const animation of layer.getAnimations({ subtree: true })) animation.playbackRate = 5;
      }
    };
  };
}
