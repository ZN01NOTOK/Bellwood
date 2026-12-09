// 在截图用的浏览器页面里跑的函数：机器检查的测量、等字体、拖文件、校准用的弄坏。
// 这些函数由 Playwright 序列化进页面执行，所以不引别的模块，只用 DOM。
// 用 DOM 类型单独检查（tsconfig.in-page.json）；主工程排除这个文件，Node 端按文件路径动态加载（见 in-page-api.ts）。

/** 量出来的一条，同 checks.ts 的 RawHit。 */
interface RawHit {
  check: "clipped" | "page-overflow" | "overlap" | "touch-target" | "truncated-no-title" | "off-scale-font" | "dot-joined" | "baseline-skew";
  rect: { x: number; y: number; w: number; h: number };
  evidence: string;
}

export async function fontsReady(): Promise<void> {
  await document.fonts.ready;
}

/** 等布局过完两帧再设滚动位置，免得和对话首帧自动贴底的 ResizeObserver 打架。 */
export async function scrollToPosition(el: HTMLElement, where: "top" | "bottom" | number): Promise<void> {
  await new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
  el.scrollTop = where === "top" ? 0 : where === "bottom" ? el.scrollHeight : where;
}

/** 在 selector 上模拟把这几个文件拖进来；drop 为 true 时顺便放下。 */
export function dragFiles(args: { selector: string; names: readonly string[]; drop?: boolean }): void {
  const target = document.querySelector(args.selector);
  if (target === null) throw new Error(`找不到 ${args.selector}`);
  const transfer = new DataTransfer();
  for (const name of args.names) transfer.items.add(new File(["demo"], name, { type: "text/plain" }));
  const r = target.getBoundingClientRect();
  const types = args.drop === true ? ["dragenter", "dragover", "drop"] : ["dragenter", "dragover"];
  for (const type of types) {
    target.dispatchEvent(new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer: transfer, clientX: r.x + r.width / 2, clientY: r.y + r.height / 2 }));
  }
}

/** 在页面里跑：只读 DOM 和样式。函数要能序列化进页面，所以不引外面的东西。 */
export function measureInPage(options: { touch: boolean; allowedFontRemTiers?: readonly number[] }): RawHit[] {
  const hits: RawHit[] = [];
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  const rectOf = (r: DOMRect) => ({ x: r.x, y: r.y, w: r.width, h: r.height });
  const describe = (el: Element): string => {
    const parts: string[] = [];
    let node: Element | null = el;
    while (node !== null && node !== document.body && parts.length < 4) {
      const label = node.getAttribute("aria-label");
      const name = node.tagName.toLowerCase() + (label ? `[aria-label="${label}"]` : node.id ? `#${node.id}` : "");
      parts.unshift(name);
      node = node.parentElement;
    }
    const text = (el.textContent ?? "").trim().replace(/\s+/g, " ").slice(0, 40);
    return `${parts.join(" > ")}${text ? ` “${text}”` : ""}`;
  };
  const visible = (el: Element): boolean => {
    const r = el.getBoundingClientRect();
    if (r.width < 2 || r.height < 2) return false;
    if (r.right <= 0 || r.bottom <= 0 || r.left >= vw || r.top >= vh) return false;
    const style = getComputedStyle(el);
    return style.visibility !== "hidden" && Number(style.opacity) > 0 && el.closest("[aria-hidden='true'], [inert]") === null;
  };
  /** 消息正文、代码块、图表里的字不算外壳，不量字号和拼接符号。 */
  const content = (el: Element) => el.closest(".markdown, pre, code, svg, textarea, [contenteditable='true'], .vega-embed, [data-image-stage]") !== null;
  const ownText = (el: Element) => [...el.childNodes].some((n) => n.nodeType === Node.TEXT_NODE && (n.textContent ?? "").trim() !== "");
  const all = [...document.body.querySelectorAll("*")].filter(visible);

  const reported = new Set<Element>();
  for (const el of all) {
    const leaf = ownText(el) || ["svg", "img", "input", "button", "textarea", "select"].includes(el.tagName.toLowerCase()) || el.getAttribute("role") === "radio";
    if (!leaf || content(el)) continue;
    let skip = false;
    for (let p = el.parentElement; p !== null; p = p.parentElement) if (reported.has(p)) skip = true;
    if (skip) continue;
    const r = el.getBoundingClientRect();
    let scrolledX = false;
    let scrolledY = false;
    for (let a = el.parentElement; a !== null && a !== document.documentElement; a = a.parentElement) {
      const style = getComputedStyle(a);
      if (style.textOverflow === "ellipsis" || style.webkitLineClamp !== "none") break;
      const cls = a.classList;
      const intentionalScrollX = cls.contains("overflow-x-auto") || cls.contains("overflow-auto") || cls.contains("overflow-x-scroll") || cls.contains("overflow-scroll");
      if (intentionalScrollX && a.scrollWidth > a.clientWidth + 1) scrolledX = true;
      if ((style.overflowY === "auto" || style.overflowY === "scroll") && a.scrollHeight > a.clientHeight + 1) scrolledY = true;
      const xClips = !scrolledX && (style.overflowX === "hidden" || style.overflowX === "clip" || ((style.overflowX === "auto" || style.overflowX === "scroll") && !intentionalScrollX));
      const yClips = !scrolledY && (style.overflowY === "hidden" || style.overflowY === "clip");
      if (!xClips && !yClips) continue;
      const c = a.getBoundingClientRect();
      const left = c.left + a.clientLeft;
      const top = c.top + a.clientTop;
      const right = left + a.clientWidth;
      const bottom = top + a.clientHeight;
      const outX = xClips && (r.right > right + 1 || r.left < left - 1);
      const outY = yClips && (r.bottom > bottom + 1 || r.top < top - 1);
      const partly = r.right > left && r.left < right && r.bottom > top && r.top < bottom;
      if ((outX || outY) && partly) {
        reported.add(el);
        const over = outX ? `右边超出 ${(r.right - right).toFixed(1)}px、左边超出 ${(left - r.left).toFixed(1)}px` : `下边超出 ${(r.bottom - bottom).toFixed(1)}px、上边超出 ${(top - r.top).toFixed(1)}px`;
        hits.push({ check: "clipped", rect: rectOf(r), evidence: `${describe(el)}（${over}，被 ${describe(a).split(" “")[0]} 裁掉）` });
        break;
      }
    }
  }

  const root = document.scrollingElement ?? document.documentElement;
  if (root.scrollWidth > root.clientWidth + 1) hits.push({ check: "page-overflow", rect: { x: 0, y: 0, w: vw, h: vh }, evidence: `页面宽 ${root.scrollWidth}px，视口 ${root.clientWidth}px` });
  for (const dialog of document.querySelectorAll("[role='dialog']")) {
    if (dialog.scrollWidth > dialog.clientWidth + 1 && visible(dialog)) hits.push({ check: "page-overflow", rect: rectOf(dialog.getBoundingClientRect()), evidence: `弹窗内容宽 ${dialog.scrollWidth}px，弹窗 ${dialog.clientWidth}px` });
  }

  const clickable = all.filter((el) => el.matches("button, a[href], input:not([type='hidden']), textarea, select, [role='button'], [role='radio'], [role='checkbox'], [role='switch'], [role='tab'], [role='menuitem'], [role='option']") && !(el as HTMLButtonElement).disabled);
  const layerOf = (el: Element) => el.closest("[data-radix-popper-content-wrapper], [role='dialog'], [role='alertdialog'], [data-vaul-drawer], [data-back-to-bottom]");
  const hittable = clickable.filter((el) => {
    const r = el.getBoundingClientRect();
    const x = Math.min(Math.max(r.left + r.width / 2, 0), vw - 1);
    const y = Math.min(Math.max(r.top + r.height / 2, 0), vh - 1);
    const top = document.elementFromPoint(x, y);
    return top !== null && (top === el || el.contains(top));
  });
  /** 元素真正点得到的那一块：滚出滚动区、被祖先裁掉的部分点不到，不算。 */
  const clickableRect = (el: Element) => {
    const r = el.getBoundingClientRect();
    let left = r.left;
    let top = r.top;
    let right = r.right;
    let bottom = r.bottom;
    for (let a = el.parentElement; a !== null && a !== document.documentElement; a = a.parentElement) {
      const style = getComputedStyle(a);
      if (style.overflowX === "visible" && style.overflowY === "visible") continue;
      const c = a.getBoundingClientRect();
      if (style.overflowX !== "visible") {
        left = Math.max(left, c.left + a.clientLeft);
        right = Math.min(right, c.left + a.clientLeft + a.clientWidth);
      }
      if (style.overflowY !== "visible") {
        top = Math.max(top, c.top + a.clientTop);
        bottom = Math.min(bottom, c.top + a.clientTop + a.clientHeight);
      }
    }
    return { left, top, right, bottom };
  };
  for (let i = 0; i < hittable.length; i++) {
    for (let j = i + 1; j < hittable.length; j++) {
      const a = hittable[i]!;
      const b = hittable[j]!;
      if (a.contains(b) || b.contains(a)) continue;
      // 浮层、弹窗、抽屉本来就盖在页面上面：只比同一层里的
      if (layerOf(a) !== layerOf(b)) continue;
      const ra = clickableRect(a);
      const rb = clickableRect(b);
      const w = Math.min(ra.right, rb.right) - Math.max(ra.left, rb.left);
      const h = Math.min(ra.bottom, rb.bottom) - Math.max(ra.top, rb.top);
      if (w > 2 && h > 2) hits.push({ check: "overlap", rect: { x: Math.max(ra.left, rb.left), y: Math.max(ra.top, rb.top), w, h }, evidence: `${describe(a)} 和 ${describe(b)} 重叠 ${w.toFixed(0)}×${h.toFixed(0)}px` });
    }
  }

  if (options.touch) {
    for (const el of hittable) {
      const r = el.getBoundingClientRect();
      const inline = el.tagName === "A" && getComputedStyle(el).display === "inline";
      // 可点范围 = 元素自己的框，或者它用 ::after 撑开的那一块（styles.css 的 .touch-target，docs/ui-standard.md 第 19 条），取大的
      const after = getComputedStyle(el, "::after");
      const expanded = after.content !== "none" && after.position === "absolute";
      const w = expanded ? Math.max(r.width, parseFloat(after.width) || 0) : r.width;
      const h = expanded ? Math.max(r.height, parseFloat(after.height) || 0) : r.height;
      if (!inline && (w < 43.5 || h < 43.5)) hits.push({ check: "touch-target", rect: rectOf(r), evidence: `${describe(el)} ${w.toFixed(0)}×${h.toFixed(0)}px` });
    }
  }

  const rootPx = parseFloat(getComputedStyle(document.documentElement).fontSize);
  const remTiers = options.allowedFontRemTiers && options.allowedFontRemTiers.length > 0 ? options.allowedFontRemTiers : [0.75, 0.84375, 0.9375, 1];
  const tiers = remTiers.map((rem) => rem * rootPx);
  for (const el of all) {
    if (!ownText(el) || content(el)) continue;
    const style = getComputedStyle(el);
    if (style.textOverflow === "ellipsis" && el.scrollWidth > el.clientWidth + 1 && el.closest("[title]") === null) {
      hits.push({ check: "truncated-no-title", rect: rectOf(el.getBoundingClientRect()), evidence: describe(el) });
    }
    const size = parseFloat(style.fontSize);
    const formField = el.matches("input, textarea, select") && size === 16;
    if (!formField && !tiers.some((t) => Math.abs(t - size) < 0.05)) {
      hits.push({ check: "off-scale-font", rect: rectOf(el.getBoundingClientRect()), evidence: `${describe(el)} 字号 ${size}px（四档是 ${tiers.slice(0, 4).map((t) => t.toFixed(2)).join("、")}px）` });
    }
    const text = [...el.childNodes].filter((n) => n.nodeType === Node.TEXT_NODE).map((n) => n.textContent ?? "").join("");
    if (/\S\s*[·|]\s*\S/.test(text)) hits.push({ check: "dot-joined", rect: rectOf(el.getBoundingClientRect()), evidence: describe(el) });
  }

  // A text run's baseline sits its font ascent below the top of its glyph box; the canvas reports that ascent without touching the DOM.
  const ctx = document.createElement("canvas").getContext("2d");
  const baselineOf = (el: Element): { y: number; size: number; rect: DOMRect } | null => {
    const node = [...el.childNodes].find((n) => n.nodeType === Node.TEXT_NODE && (n.textContent ?? "").trim() !== "");
    if (node === undefined || ctx === null) return null;
    const range = document.createRange();
    range.selectNodeContents(node);
    const box = range.getClientRects()[0];
    if (box === undefined) return null;
    const style = getComputedStyle(el);
    ctx.font = `${style.fontStyle} ${style.fontWeight} ${style.fontSize} ${style.fontFamily}`;
    return { y: box.top + ctx.measureText(node.textContent ?? "").fontBoundingBoxAscent, size: parseFloat(style.fontSize), rect: el.getBoundingClientRect() };
  };
  for (const row of all) {
    const style = getComputedStyle(row);
    if (!style.display.endsWith("flex") || !style.flexDirection.startsWith("row") || style.alignItems !== "center" || content(row)) continue;
    // Buttons, chips, and badges are boxes centered on purpose; only bare text runs need a shared baseline.
    const bare = (c: Element) => {
      const cs = getComputedStyle(c);
      return !c.matches("button, a, input, select, textarea, [role='button']") && cs.backgroundColor === "rgba(0, 0, 0, 0)" && parseFloat(cs.borderTopWidth) === 0 && parseFloat(cs.borderBottomWidth) === 0;
    };
    const runs = [...row.children].filter((c) => ownText(c) && visible(c) && bare(c)).map((c) => ({ el: c, line: baselineOf(c) }));
    for (let i = 0; i < runs.length; i++) {
      for (let j = i + 1; j < runs.length; j++) {
        const a = runs[i]!.line;
        const b = runs[j]!.line;
        if (a === null || b === null || Math.abs(a.size - b.size) < 0.05) continue;
        if (Math.min(a.rect.bottom, b.rect.bottom) - Math.max(a.rect.top, b.rect.top) <= 0) continue;
        const skew = Math.abs(a.y - b.y);
        if (skew > 0.5) hits.push({ check: "baseline-skew", rect: rectOf(row.getBoundingClientRect()), evidence: `${describe(runs[i]!.el)}（${a.size}px）和${describe(runs[j]!.el)}（${b.size}px）基线差 ${skew.toFixed(1)}px` });
      }
    }
  }
  return hits;
}

/** Same shapes as structure-checks.ts FrameBox, EdgeItem, and ComposerBox; this file cannot import them. */
interface FrameBox {
  label: string;
  rect: { x: number; y: number; w: number; h: number };
  sides: [number, number, number, number];
  dashed: boolean;
  ring: number;
  dot: boolean;
  control: boolean;
  media: boolean;
  quote: boolean;
  frameParent: number;
}
interface EdgeItem {
  column: string;
  label: string;
  left: number;
  top: number;
  bottom: number;
}
interface ComposerBox {
  label: string;
  rect: { x: number; y: number; w: number; h: number };
  resting: boolean;
}

/** Reads every visible border, inset ring, navigation-column row start, and composer; structure-checks.ts judges them. Read-only. */
export function collectStructureInPage(): { frames: FrameBox[]; edges: EdgeItem[]; composers: ComposerBox[] } {
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  // describe and visible repeat measureInPage's: Playwright serializes each page function alone, so they cannot share helpers.
  const describe = (el: Element): string => {
    const parts: string[] = [];
    let node: Element | null = el;
    while (node !== null && node !== document.body && parts.length < 4) {
      const label = node.getAttribute("aria-label");
      parts.unshift(node.tagName.toLowerCase() + (label ? `[aria-label="${label}"]` : node.id ? `#${node.id}` : ""));
      node = node.parentElement;
    }
    const text = (el.textContent ?? "").trim().replace(/\s+/g, " ").slice(0, 40);
    return `${parts.join(" > ")}${text ? ` “${text}”` : ""}`;
  };
  const visible = (el: Element): boolean => {
    const r = el.getBoundingClientRect();
    if (r.width < 2 || r.height < 2 || r.right <= 0 || r.bottom <= 0 || r.left >= vw || r.top >= vh) return false;
    const style = getComputedStyle(el);
    return style.visibility !== "hidden" && Number(style.opacity) > 0 && el.closest("[aria-hidden='true'], [inert]") === null;
  };
  const CONTROL = "button, a[href], input, textarea, select, [role='button'], [role='radio'], [role='radiogroup'], [role='checkbox'], [role='switch'], [role='tab'], [role='tablist'], [role='menuitem'], [role='option'], [role='combobox'], [role='textbox']";
  // A frame drawn around one text field (the composer, a card's reply, a search box) is that field's edge, not a box.
  const FIELD_SHELL = ":has(> input:not([type='hidden']), > textarea, > select, > [contenteditable='true'])";
  const OVERLAY = "[role='dialog'], [role='alertdialog'], [data-radix-popper-content-wrapper], [role='listbox'], [role='menu'], [data-vaul-drawer], .shell-sheet";
  const alphaOf = (color: string): number => {
    if (color === "" || color === "transparent") return 0;
    const slash = /\/\s*([\d.]+)(%?)\s*\)$/.exec(color);
    if (slash !== null) return parseFloat(slash[1]!) / (slash[2] === "%" ? 100 : 1);
    const rgba = /^rgba\([^,]+,[^,]+,[^,]+,\s*([\d.]+)\)$/.exec(color);
    return rgba === null ? 1 : parseFloat(rgba[1]!);
  };
  const SIDES = ["top", "right", "bottom", "left"] as const;
  const ringOf = (shadow: string): number => {
    let widest = 0;
    for (const part of shadow === "none" ? [] : shadow.split(/,(?![^(]*\))/)) {
      if (!part.includes("inset")) continue;
      const color = /(?:rgba?|color|oklab|oklch|hsla?)\([^)]*\)/.exec(part)?.[0] ?? "";
      const [x, y, blur, spread] = (part.replace(color, "").match(/-?[\d.]+px/g) ?? []).map(parseFloat);
      if (x === 0 && y === 0 && blur === 0 && spread !== undefined && alphaOf(color) >= 0.05) widest = Math.max(widest, spread);
    }
    return widest;
  };

  const index = new Map<Element, number>();
  const frames: FrameBox[] = [];
  for (const el of document.body.querySelectorAll("*")) {
    if (el.parentElement?.closest("svg") || !visible(el)) continue;
    const style = getComputedStyle(el);
    const sides = SIDES.map((side) => {
      const kind = style.getPropertyValue(`border-${side}-style`);
      if (kind === "none" || kind === "hidden" || alphaOf(style.getPropertyValue(`border-${side}-color`)) < 0.05) return 0;
      return parseFloat(style.getPropertyValue(`border-${side}-width`)) || 0;
    }) as [number, number, number, number];
    const ring = ringOf(style.boxShadow);
    if (Math.max(...sides) === 0 && ring === 0) continue;
    const r = el.getBoundingClientRect();
    index.set(el, frames.length);
    frames.push({
      label: describe(el),
      rect: { x: r.x, y: r.y, w: r.width, h: r.height },
      sides,
      dashed: SIDES.some((side) => style.getPropertyValue(`border-${side}-style`) === "dashed"),
      ring,
      dot: (parseFloat(style.borderTopLeftRadius) || 0) >= Math.min(r.width, r.height) / 2 - 0.5,
      control: el.closest(CONTROL) !== null || el.matches(FIELD_SHELL),
      media: el.matches("img, video, canvas") || (el.children.length === 1 && el.firstElementChild!.matches("img, video, canvas")),
      quote: el.matches("blockquote"),
      frameParent: -1,
    });
  }
  for (const [el, i] of index) {
    for (let a = el.parentElement; a !== null && !a.matches(OVERLAY); a = a.parentElement) {
      const j = index.get(a);
      if (j !== undefined && frames[j]!.sides.every((w) => w > 0)) {
        frames[i]!.frameParent = j;
        break;
      }
    }
  }

  const COLUMNS = [
    [".sidebar-list", "左栏"],
    [".right-rail-scroll", "右栏"],
    ["[role='tablist'][aria-orientation='vertical']", "设置分类"],
    [".info-list", "设置内容"],
  ] as const;
  const edges: EdgeItem[] = [];
  for (const [selector, column] of COLUMNS) {
    for (const root of document.querySelectorAll(selector)) {
      if (!visible(root)) continue;
      for (const el of root.querySelectorAll("*")) {
        const graphic = el.matches("svg, img, [data-slot='avatar']");
        // Avatars and icons are aria-hidden decoration, but they are what the eye lines a row up by.
        const drawn = graphic ? el.getBoundingClientRect().width >= 2 && getComputedStyle(el).visibility !== "hidden" : visible(el);
        if (!drawn || el.closest(".markdown") !== null) continue;
        let left: number | null = null;
        if (graphic) {
          if (el.parentElement?.closest("svg, [data-slot='avatar']")) continue;
          left = el.getBoundingClientRect().left;
        } else {
          const text = [...el.childNodes].find((n) => n.nodeType === Node.TEXT_NODE && (n.textContent ?? "").trim() !== "");
          if (text === undefined) continue;
          const range = document.createRange();
          range.selectNodeContents(text);
          left = range.getClientRects()[0]?.left ?? null;
        }
        if (left === null) continue;
        const r = el.getBoundingClientRect();
        edges.push({ column, label: describe(el), left, top: r.top, bottom: r.bottom });
      }
    }
  }
  const composers: ComposerBox[] = [...document.querySelectorAll(".composer-frame")].filter(visible).map((el) => {
    const r = el.getBoundingClientRect();
    return { label: describe(el).split(" “")[0]!, rect: { x: r.x, y: r.y, w: r.width, h: r.height }, resting: el.getAttribute("data-multiline") !== "true" };
  });
  return { frames, edges, composers };
}

interface ConcentricRadiusPairInPage {
  label: string;
  parentLabel: string;
  rect: { x: number; y: number; w: number; h: number };
  rOut: number;
  rIn: number;
  minInset: number;
  maxCornerInset: number;
  corner: "topLeft" | "topRight" | "bottomRight" | "bottomLeft";
}
interface HeaderKeylinePairInPage {
  panel: string;
  headerLabel: string;
  bodyLabel: string;
  rect: { x: number; y: number; w: number; h: number };
  headerLeft: number;
  bodyLeft: number;
}
interface HeaderButtonGroupInPage {
  headerLabel: string;
  rect: { x: number; y: number; w: number; h: number };
  buttons: Array<{
    label: string;
    rect: { x: number; y: number; w: number; h: number };
    width: number;
    height: number;
    svgWidth: number;
    svgHeight: number;
  }>;
}
interface TypeRoleSampleInPage {
  label: string;
  rect: { x: number; y: number; w: number; h: number };
  fontSize: number;
  fontWeight: number;
  lineHeight: number;
  isFormField: boolean;
  isBadge: boolean;
}
interface StatusSyncSampleInPage {
  workerId: string;
  source: string;
  status: string;
  label: string;
  rect: { x: number; y: number; w: number; h: number };
}
interface HigGeometryInPage {
  rootPx: number;
  radiiPairs: ConcentricRadiusPairInPage[];
  headerKeylines: HeaderKeylinePairInPage[];
  headerGroups: HeaderButtonGroupInPage[];
  typeSamples: TypeRoleSampleInPage[];
  statusSamples: StatusSyncSampleInPage[];
}

/** Collects HIG geometry (concentric radii, header/body keylines, header icon button sizing, shell type roles, and worker status sync) in page. Read-only. */
export function collectHigGeometryInPage(): HigGeometryInPage {
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  const rootPx = parseFloat(getComputedStyle(document.documentElement).fontSize) || 16;
  const rectOf = (r: DOMRect) => ({ x: r.x, y: r.y, w: r.width, h: r.height });
  const describe = (el: Element): string => {
    const parts: string[] = [];
    let node: Element | null = el;
    while (node !== null && node !== document.body && parts.length < 4) {
      const label = node.getAttribute("aria-label");
      parts.unshift(node.tagName.toLowerCase() + (label ? `[aria-label="${label}"]` : node.id ? `#${node.id}` : ""));
      node = node.parentElement;
    }
    const text = (el.textContent ?? "").trim().replace(/\s+/g, " ").slice(0, 40);
    return `${parts.join(" > ")}${text ? ` “${text}”` : ""}`;
  };
  const visible = (el: Element): boolean => {
    const r = el.getBoundingClientRect();
    if (r.width < 2 || r.height < 2 || r.right <= 0 || r.bottom <= 0 || r.left >= vw || r.top >= vh) return false;
    const style = getComputedStyle(el);
    return style.visibility !== "hidden" && Number(style.opacity) > 0 && el.closest("[aria-hidden='true'], [inert]") === null;
  };
  const content = (el: Element) => el.closest(".markdown, pre, code, svg, textarea, [contenteditable='true'], .vega-embed") !== null;
  const ownText = (el: Element) => [...el.childNodes].some((n) => n.nodeType === Node.TEXT_NODE && (n.textContent ?? "").trim() !== "");
  const OVERLAY = "[role='dialog'], [role='alertdialog'], [data-radix-popper-content-wrapper], [role='listbox'], [role='menu'], [data-vaul-drawer], .shell-sheet";
  const corners = [
    ["topLeft", "borderTopLeftRadius", "top", "left"],
    ["topRight", "borderTopRightRadius", "top", "right"],
    ["bottomRight", "borderBottomRightRadius", "bottom", "right"],
    ["bottomLeft", "borderBottomLeftRadius", "bottom", "left"],
  ] as const;

  const radiiPairs: ConcentricRadiusPairInPage[] = [];
  const all = [...document.body.querySelectorAll("*")].filter(visible);
  for (const el of all) {
    if (el.closest("svg") || content(el) || el.matches(OVERLAY)) continue;
    const st = getComputedStyle(el);
    const r = el.getBoundingClientRect();
    const isCircle = (parseFloat(st.borderTopLeftRadius) || 0) >= Math.min(r.width, r.height) / 2 - 0.5;
    if (isCircle) continue;
    const childRadii = {
      topLeft: parseFloat(st.borderTopLeftRadius) || 0,
      topRight: parseFloat(st.borderTopRightRadius) || 0,
      bottomRight: parseFloat(st.borderBottomRightRadius) || 0,
      bottomLeft: parseFloat(st.borderBottomLeftRadius) || 0,
    };
    const hasChildRadius = Math.max(childRadii.topLeft, childRadii.topRight, childRadii.bottomRight, childRadii.bottomLeft) > 0;
    const hasSurface =
      (st.backgroundColor !== "rgba(0, 0, 0, 0)" && st.backgroundColor !== "transparent") ||
      el.matches("img, video, canvas");
    if (!hasChildRadius && !hasSurface) continue;

    let parent: Element | null = el.parentElement;
    while (parent !== null && parent !== document.body) {
      const pst = getComputedStyle(parent);
      const pr = parent.getBoundingClientRect();
      const prMax = Math.max(
        parseFloat(pst.borderTopLeftRadius) || 0,
        parseFloat(pst.borderTopRightRadius) || 0,
        parseFloat(pst.borderBottomRightRadius) || 0,
        parseFloat(pst.borderBottomLeftRadius) || 0,
      );
      const pCircle = (parseFloat(pst.borderTopLeftRadius) || 0) >= Math.min(pr.width, pr.height) / 2 - 0.5;
      if (prMax >= 4 && !pCircle) {
        const insets = {
          top: r.top - pr.top,
          right: pr.right - r.right,
          bottom: pr.bottom - r.bottom,
          left: r.left - pr.left,
        };
        for (const [cornerName, radiusProp, edgeA, edgeB] of corners) {
          const rOut = parseFloat(pst[radiusProp]) || 0;
          const rIn = childRadii[cornerName];
          const ia = insets[edgeA];
          const ib = insets[edgeB];
          if (rOut < 4 || ia < -1 || ib < -1 || ia >= rOut || ib >= rOut) continue;
          const minInset = Math.max(0, Math.min(ia, ib));
          const maxCornerInset = Math.max(0, Math.max(ia, ib));
          if (rIn === 0 && !(minInset <= 2 && maxCornerInset <= 2 && hasSurface)) continue;
          const parentClips = pst.overflowX !== "visible" && pst.overflowY !== "visible";
          if (rIn === 0 && parentClips && minInset <= 2 && maxCornerInset <= 2) continue;
          radiiPairs.push({
            label: describe(el),
            parentLabel: describe(parent).split(" “")[0]!,
            rect: rectOf(r),
            rOut,
            rIn,
            minInset,
            maxCornerInset,
            corner: cornerName,
          });
        }
        break;
      }
      if (parent.matches(OVERLAY)) break;
      parent = parent.parentElement;
    }
  }

  const firstContentLeft = (root: Element): { left: number; label: string } | null => {
    let best: { left: number; label: string; top: number } | null = null;
    for (const el of root.querySelectorAll("*")) {
      if (el.closest(".markdown, [data-panel-state], .info-heading.justify-end") !== null) continue;
      const graphic = el.matches("svg, img, [data-slot='avatar']");
      const field = el.matches("input, textarea");
      const drawn = graphic ? el.getBoundingClientRect().width >= 2 && getComputedStyle(el).visibility !== "hidden" : visible(el);
      if (!drawn) continue;
      let left: number | null = null;
      let top = el.getBoundingClientRect().top;
      if (graphic) {
        if (el.parentElement?.closest("svg, [data-slot='avatar']")) continue;
        left = el.getBoundingClientRect().left;
      } else if (field) {
        const hasText =
          (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) &&
          (el.value.trim() !== "" || el.placeholder.trim() !== "");
        if (!hasText) continue;
        const cs = getComputedStyle(el);
        const r = el.getBoundingClientRect();
        left = r.left + (parseFloat(cs.paddingLeft) || 0) + (parseFloat(cs.borderLeftWidth) || 0);
        top = r.top + (parseFloat(cs.paddingTop) || 0) + (parseFloat(cs.borderTopWidth) || 0);
      } else {
        const text = [...el.childNodes].find((n) => n.nodeType === Node.TEXT_NODE && (n.textContent ?? "").trim() !== "");
        if (text === undefined) continue;
        const range = document.createRange();
        range.selectNodeContents(text);
        const rect = range.getClientRects()[0];
        left = rect?.left ?? null;
        if (rect !== undefined) top = rect.top;
      }
      if (left === null) continue;
      // Grouped cards on the Info sheet put their box edge on the keyline and inset their rows, as Settings does.
      const card = el.closest(".info-sheet .info-card");
      if (card !== null) left = card.getBoundingClientRect().left;
      if (best === null || top < best.top - 4 || (Math.abs(top - best.top) <= 4 && left < best.left)) {
        best = { left, label: describe(el), top };
      }
    }
    return best === null ? null : { left: best.left, label: best.label };
  };

  const headerKeylines: HeaderKeylinePairInPage[] = [];
  for (const panel of document.querySelectorAll(".work-panel, [data-panel-root]")) {
    if (!visible(panel)) continue;
    const header = panel.querySelector(":scope > header");
    const body =
      [...panel.querySelectorAll("[data-panel-body], .right-rail-scroll, .info-list")].find(visible) ?? null;
    if (header === null || body === null || !visible(header) || !visible(body)) continue;
    const backBtn = header.querySelector("button[aria-label^='Back'] svg");
    const headStart =
      backBtn !== null && backBtn.getBoundingClientRect().width >= 2
        ? { left: backBtn.getBoundingClientRect().left, label: describe(backBtn) }
        : firstContentLeft(header);
    const bodyStart = firstContentLeft(body);
    if (headStart !== null && bodyStart !== null) {
      headerKeylines.push({
        panel: describe(panel).split(" “")[0]!,
        headerLabel: headStart.label,
        bodyLabel: bodyStart.label,
        rect: rectOf(header.getBoundingClientRect()),
        headerLeft: headStart.left,
        bodyLeft: bodyStart.left,
      });
    }
  }

  const headerGroups: HeaderButtonGroupInPage[] = [];
  for (const header of document.querySelectorAll("header")) {
    if (!visible(header)) continue;
    const buttons: HeaderButtonGroupInPage["buttons"] = [];
    for (const btn of header.querySelectorAll("button")) {
      if (!visible(btn) || btn.classList.contains("side-chat-trigger") || btn.querySelector("[data-slot='avatar']") !== null) continue;
      const text = (btn.textContent ?? "").trim();
      const svg = btn.querySelector("svg");
      if (text !== "" || svg === null) continue;
      const br = btn.getBoundingClientRect();
      const sr = svg.getBoundingClientRect();
      buttons.push({
        label: btn.getAttribute("aria-label") || describe(btn),
        rect: rectOf(br),
        width: br.width,
        height: br.height,
        svgWidth: sr.width,
        svgHeight: sr.height,
      });
    }
    if (buttons.length >= 2) {
      headerGroups.push({ headerLabel: describe(header).split(" “")[0]!, rect: rectOf(header.getBoundingClientRect()), buttons });
    }
  }

  const typeSamples: TypeRoleSampleInPage[] = [];
  for (const el of all) {
    if (!ownText(el) || content(el)) continue;
    const st = getComputedStyle(el);
    const fontSize = parseFloat(st.fontSize);
    const fontWeight = parseInt(st.fontWeight, 10) || 400;
    const lhRaw = st.lineHeight;
    const lineHeight = lhRaw === "normal" ? fontSize * 1.2 : parseFloat(lhRaw);
    if (!Number.isFinite(fontSize) || !Number.isFinite(lineHeight)) continue;
    typeSamples.push({
      label: describe(el),
      rect: rectOf(el.getBoundingClientRect()),
      fontSize,
      fontWeight,
      lineHeight,
      isFormField: el.matches("input, textarea, select"),
      isBadge: el.classList.contains("badge-pop") || el.getAttribute("data-testid")?.includes("badge") === true,
    });
  }

  const statusSamples: StatusSyncSampleInPage[] = [];
  for (const el of document.querySelectorAll("[data-work-status][data-worker-id], .work-status-icon[data-status]")) {
    const r = el.getBoundingClientRect();
    if (r.width < 2 || r.height < 2 || getComputedStyle(el).visibility === "hidden") continue;
    const status = el.getAttribute("data-work-status") ?? el.getAttribute("data-status");
    const host = el.closest("[data-worker-id]");
    const workerId = el.getAttribute("data-worker-id") ?? host?.getAttribute("data-worker-id");
    if (!status || !workerId) continue;
    const source =
      el.getAttribute("data-worker-status-source") ??
      host?.getAttribute("data-worker-status-source") ??
      (el.closest("header") !== null ? "header" : "card");
    statusSamples.push({ workerId, source, status, label: describe(el), rect: rectOf(r) });
  }

  return { rootPx, radiiPairs, headerKeylines, headerGroups, typeSamples, statusSamples };
}

/** 校准用的弄坏（mutations.ts 的 MUTATIONS）：只改这个页面里的样式和元素，id 认不出抛错。前置：页面是基准图那一屏（小林的对话三栏）。 */
export function applyMutationInPage(id: string): void {
  const one = (selector: string, root: ParentNode = document): HTMLElement => {
    const el = root.querySelector<HTMLElement>(selector);
    if (el === null) throw new Error(`弄坏 ${id}：找不到 ${selector}`);
    return el;
  };
  const byText = (root: ParentNode, selector: string, text: string): HTMLElement => {
    const el = [...root.querySelectorAll<HTMLElement>(selector)].find((e) => (e.textContent ?? "").includes(text));
    if (el === undefined) throw new Error(`弄坏 ${id}：${selector} 里找不到“${text}”`);
    return el;
  };
  const cardOf = (el: HTMLElement): HTMLElement => {
    for (let p: HTMLElement | null = el; p !== null; p = p.parentElement) if (parseFloat(getComputedStyle(p).borderTopWidth) > 0 && p !== el) return p;
    throw new Error(`弄坏 ${id}：找不到卡片`);
  };
  const rail = one('[aria-label="Work panel"]');
  const log = one('[aria-label="Messages"]');
  const nav = one('[aria-label="Studio Mac"]');
  const pmRows = () => nav.querySelectorAll<HTMLElement>(".project-row > button");
  // 拍板的选项只在对话里那张提问卡上（右栏里那一步是一行跳转，没有选项）
  const askOptions = [...byText(log, '[role="group"][aria-label="Options"]', "60 秒").querySelectorAll<HTMLElement>("button")];
  switch (id) {
    case "clip-right": {
      const option = askOptions[0]!;
      cardOf(option).style.overflow = "hidden";
      for (const b of askOptions) b.style.width = "calc(100% + 72px)";
      return;
    }
    case "covered-message": {
      const frame = one("[data-multiline]");
      frame.style.transform = "translateY(-104px)";
      frame.style.position = "relative";
      frame.style.zIndex = "10";
      return;
    }
    case "low-contrast":
      for (const el of log.querySelectorAll<HTMLElement>(".markdown, article")) el.style.color = "#cdcdcd";
      return;
    case "misalign": {
      const row = pmRows()[2];
      if (row === undefined) throw new Error("弄坏 misalign：左栏不到 3 行");
      row.style.transform = "translateX(6px)";
      return;
    }
    case "gradient-shadow": {
      const send = one('[aria-label="Send"]');
      Object.assign(send.style, { backgroundImage: "linear-gradient(135deg, #4f46e5, #a855f7)", boxShadow: "0 8px 22px rgba(79, 70, 229, 0.55)", color: "#fff", opacity: "1" });
      return;
    }
    case "cramped":
      for (const el of [rail, ...rail.querySelectorAll<HTMLElement>("*")]) {
        const style = getComputedStyle(el);
        el.style.paddingTop = `${parseFloat(style.paddingTop) / 2}px`;
        el.style.paddingBottom = `${parseFloat(style.paddingBottom) / 2}px`;
        if (style.rowGap !== "normal") el.style.rowGap = `${parseFloat(style.rowGap) / 2}px`;
        el.style.lineHeight = "1.1";
      }
      return;
    case "two-primaries": {
      // 提问卡的选项平时都是白底细边框；把头两个都涂成实心强调色
      const vars = getComputedStyle(log);
      const fill = vars.getPropertyValue("--primary").trim();
      const ink = vars.getPropertyValue("--primary-foreground").trim();
      for (const option of askOptions.slice(0, 2)) {
        Object.assign(option.style, { backgroundColor: fill, color: ink, borderColor: fill });
        for (const child of option.querySelectorAll<HTMLElement>("*")) Object.assign(child.style, { color: ink, backgroundColor: "transparent", borderColor: ink });
      }
      return;
    }
    case "small-preview": {
      const body = parseFloat(getComputedStyle(document.body).fontSize);
      for (const row of pmRows()) for (const el of row.querySelectorAll<HTMLElement>("*")) if (parseFloat(getComputedStyle(el).fontSize) < body - 0.5) el.style.fontSize = "11px";
      return;
    }
    case "dot-suffix": {
      const heading = one('main h1');
      const extra = document.createElement("span");
      extra.textContent = " · agent-hub · Orchestrate · 3 Pieces";
      Object.assign(extra.style, { color: "#71717a", fontWeight: "400", fontSize: "0.84375rem", marginLeft: "6px" });
      heading.append(extra);
      return;
    }
    case "radius-mix": {
      const options = byText(log, '[role="group"][aria-label="Options"]', "60 秒");
      cardOf(options).style.borderRadius = "4px";
      return;
    }
    default:
      throw new Error(`没有叫 ${id} 的弄坏`);
  }
}
