import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { defaultLookOf } from "../../../src/shared/slimes.ts";
import { ProjectList } from "../../../src/web/components/ProjectList.tsx";
import "../../../src/web/styles.css";

const frame = () => new Promise(requestAnimationFrame);
const control = document.head.appendChild(document.createElement("style"));
const root = createRoot(document.getElementById("root"));
const entries = Array.from({ length: 15 }, (_, i) => ({
  id: i + 1, name: `Project ${i + 1}`, look: defaultLookOf(i + 1),
  pm: { id: i + 1, archivedAt: null, pinnedAt: i < 3 ? i : null },
}));

window.prepare = async (fraction, mode, edge) => {
  const input = mode === "original" || mode === "tile";
  const animation = "slime-hop var(--motion-hop) ease-out";
  control.textContent = {
    tile: `.shell-list .avatar-tile:hover > .slime-pet {animation:${animation}}`,
    layer: ".shell-list .sidebar-list {transform:translateZ(0)}",
  }[mode] ?? "";
  document.documentElement.style.zoom = fraction ? "1.1" : "";
  flushSync(() => root.render(
    <div className="shell-group h-full" style={{ width: 260 }}>
      <ProjectList layout="column" computer={{ key: "local", name: "Test", status: "online" }}
        entries={entries.slice(0, fraction ? 15 : 5)} active={{ device: "local", id: 1 }}
        waiting={new Set()} asking={new Set()} readOnly={false} />
    </div>,
  ));
  const list = document.querySelector(".sidebar-list");
  list.scrollTop = fraction ? 9 : 0;
  await frame();
  await document.fonts.ready;
  const pets = [...list.querySelectorAll(".avatar-tile svg")];
  const target = pets[2];
  const row = target.closest(".project-row");
  if (!input) row.querySelector(".row-shortcuts").style.display = "flex";
  await frame();
  // Older WebKit reports pre-zoom client rectangles.
  const group = document.querySelector(".shell-group");
  const factor = (fraction ? 1.1 : 1) * group.offsetWidth / group.getBoundingClientRect().width;
  const rect = (node) => {
    const b = node.getBoundingClientRect();
    return new DOMRect(b.x * factor, b.y * factor, b.width * factor, b.height * factor);
  };
  const box = rect(target);
  const x = box.x + box.width / 2;
  const y = box.y + box.height / 2;
  const point = [x, edge ? box.bottom - 0.9 : y];
  const stats = { dpr: devicePixelRatio, factor, scroll: list.scrollTop, hoverMedia: matchMedia("(hover:hover)").matches,
    from: [x + 65, y], to: point, rowHover: false, svgHover: 0, tileHover: 0,
    base: 0, hit: 0, enter: 0, start: 0, cancel: 0, end: 0,
    frames: 0, motion: 0, lost: 0, drift: 0, shots: 0, movingShots: 0, px: {} };
  const abort = new AbortController();
  const listen = (node, type, fn) => node.addEventListener(type, fn, { signal: abort.signal });
  listen(document, "pointermove", (event) => {
    if (!event.isTrusted) return;
    stats[stats.frames ? "moveTo" : "moveFrom"] = [event.clientX, event.clientY];
    if (!row.contains(event.target)) return;
    if (target.contains(event.target)) {
      stats.hit++;
      stats.pointer = [event.clientX, event.clientY];
    }
    else if (!stats.frames) stats.base++;
  });
  listen(target, "pointerenter", () => stats.enter++);
  for (const key of ["start", "cancel", "end"]) listen(target, "animation" + key, () => stats[key]++);

  const regions = {
    pin: list.querySelector('[aria-label="Pinned"] h2 svg'), inline: row.querySelector(".row-shortcuts svg"),
    a0: pets[0], t0: pets[0].parentNode, a1: pets[1], t1: pets[1].parentNode, target,
  };
  const hop = getComputedStyle(target).getPropertyValue("--motion-hop").trim();
  const duration = parseFloat(hop) * (hop.endsWith("ms") ? 1 : 1000);
  let boxes, baseline, raf, start;
  window.settle = async () => {
    for (let n = 0; input && !stats.base && n < 12; n++) await frame();
    await Promise.allSettled(row.getAnimations({ subtree: true }).map((a) => a.finished));
    boxes = Object.fromEntries(Object.entries(regions).map(([name, node]) => [name, rect(node)]));
    stats.inline = boxes.inline.width;
    stats.rowHover = row.matches(":hover");
    return point;
  };
  function sample() {
    stats.frames++;
    if (target.matches(":hover")) stats.svgHover++;
    if (target.parentNode.matches(":hover")) stats.tileHover++;
    if (Math.abs(rect(target).y - boxes.target.y) > 0.1) stats.motion++;
    if (!target.contains(document.elementFromPoint(...point))) stats.lost++;
    stats.drift = Math.max(stats.drift, Math.abs(list.scrollTop - stats.scroll));
    for (const [name, node] of Object.entries(regions)) {
      if (name === "target") continue;
      const b = rect(node);
      stats.drift = Math.max(stats.drift, Math.abs(b.x - boxes[name].x), Math.abs(b.y - boxes[name].y));
    }
    raf = requestAnimationFrame(sample);
  }
  window.begin = () => {
    start = performance.now();
    sample();
    if (!input && mode !== "still") target.style.animation = animation;
  };
  window.capture = async (png) => {
    if (png) {
      const image = new Image();
      image.src = "data:image/png;base64," + png;
      await image.decode();
      const canvas = document.createElement("canvas");
      canvas.width = image.width;
      canvas.height = image.height;
      const ctx = canvas.getContext("2d");
      ctx.drawImage(image, 0, 0);
      const pixels = ctx.getImageData(0, 0, image.width, image.height).data;
      stats.scale = image.width / 320;
      if (!stats.frames) baseline = pixels;
      else if (baseline) {
        stats.shots++;
        for (const [key, b] of Object.entries(boxes)) {
          const peak = peakDelta(b, key === "t0" ? boxes.a0 : key === "t1" ? boxes.a1 : null, pixels, baseline, image.width, stats.scale);
          stats.px[key] = Math.max(stats.px[key] ?? 0, peak);
          if (key === "target" && peak > 16) stats.movingShots++;
        }
      }
    }
    await frame();
    return performance.now() - start >= (input ? 2 : 1.5) * duration;
  };
  window.finish = () => {
    cancelAnimationFrame(raf);
    abort.abort();
    if (!input) {
      target.style.removeProperty("animation");
      row.querySelector(".row-shortcuts").style.removeProperty("display");
    }
    const still = mode === "still";
    const source = input
      ? stats.hoverMedia && stats.base && stats.rowHover && stats.hit && stats.svgHover && stats.tileHover
      : !stats.hit && !stats.tileHover && !stats.rowHover;
    const motion = still ? !stats.start && !stats.motion && !stats.movingShots : stats.start && stats.motion && stats.movingShots;
    const valid = source && stats.inline && stats.shots && motion;
    return [valid ? "observed" : "inconclusive", JSON.stringify(stats)].join(" ");
  };
  return stats.from;
};

function peakDelta(box, exclude, pixels, base, width, scale) {
  let peak = 0;
  for (let y = Math.floor(box.top * scale); y < box.bottom * scale; y++) {
    for (let x = Math.floor(box.left * scale); x < box.right * scale; x++) {
      if (exclude && x >= Math.floor(exclude.left * scale) && x < exclude.right * scale &&
          y >= Math.floor(exclude.top * scale) && y < exclude.bottom * scale) continue;
      const i = (y * width + x) * 4;
      for (let c = i; c < i + 3; c++) peak = Math.max(peak, Math.abs(pixels[c] - base[c]));
    }
  }
  return peak;
}
