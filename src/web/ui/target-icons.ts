import { createElement } from "react";
import type { Icon, IconProps } from "./icons.ts";

// Same names and props as icons.ts, so a screen moves by changing this one import.
type Shape =
  | string
  | { solid: true; d: string }
  | { solid?: true; cx: number; cy: number; r: number }
  | { x: number; y: number; width: number; height: number; rx: number };

const labelled = (props: IconProps): boolean => props["aria-label"] !== undefined || props["aria-labelledby"] !== undefined || props.role !== undefined;

function shapeOf(shape: Shape, key: number) {
  // The stroke keeps its width whatever size the icon is drawn at.
  const line = { key, vectorEffect: "non-scaling-stroke" as const };
  if (typeof shape === "string") return createElement("path", { ...line, d: shape });
  if ("d" in shape) return createElement("path", { ...line, d: shape.d, fill: "currentColor" });
  if ("cx" in shape) {
    const { solid, ...circle } = shape;
    return createElement("circle", { ...line, ...circle, ...(solid ? { fill: "currentColor", stroke: "none" } : {}) });
  }
  return createElement("rect", { ...line, ...shape });
}

/* @__NO_SIDE_EFFECTS__ */
function draw(name: string, ...shapes: readonly Shape[]): Icon {
  const TargetIcon = (props: IconProps) =>
    createElement(
      "svg",
      {
        width: "1rem",
        height: "1rem",
        viewBox: "0 0 16 16",
        fill: "none",
        stroke: "currentColor",
        strokeLinecap: "round",
        strokeLinejoin: "round",
        "data-icon": name,
        ...(labelled(props) ? {} : { "aria-hidden": true }),
        ...props,
        strokeWidth: 1.5,
      } as IconProps,
      ...shapes.map(shapeOf),
    );
  TargetIcon.displayName = name;
  return TargetIcon;
}

export const Archive = draw("Archive", { x: 1.75, y: 2.25, width: 12.5, height: 3.5, rx: 1 }, "M2.750 5.750v6a2 2 0 0 0 2 2h6.500a2 2 0 0 0 2-2v-6M7 8.750h2");
export const ArrowLeft = draw("ArrowLeft", "M13.250 8H2.750M7 3.750 2.750 8 7 12.250");
export const ArrowUp = draw("ArrowUp", "M8 13.250V2.750M3.750 7 8 2.750 12.250 7");
export const Bell = draw("Bell", "M8 1.75A4 4 0 0 0 4 5.75c0 2.600-.55 3.700-1.350 4.650-.45.55-.1 1.350.6 1.350h9.500c.7 0 1.050-.8.6-1.350C12.550 9.450 12 8.350 12 5.750a4 4 0 0 0-4-4Z", "M6.500 14.250h3");
export const Blocks = draw("Blocks", { x: 1.75, y: 1.75, width: 4.5, height: 4.5, rx: 1.25 }, { x: 1.75, y: 9.75, width: 4.5, height: 4.5, rx: 1.25 }, { x: 9.75, y: 9.75, width: 4.5, height: 4.5, rx: 1.25 }, "M12 2v4M10 4h4");
export const Bot = draw("Bot", { x: 1.75, y: 4.75, width: 12.5, height: 9, rx: 2.5 }, "M8 4.750V2.250M5.750 8.500V10M10.250 8.500V10", { solid: true, cx: 8, cy: 2, r: 1 });
export const Cable = draw("Cable", "M5.750 1.750v3M10.250 1.750v3M3.750 4.750h8.500v2.500a4.250 4.250 0 0 1-8.500 0ZM8 11.500v2.750");
export const CalendarClock = draw("CalendarClock", { x: 2.25, y: 2.75, width: 11.5, height: 11.5, rx: 2 }, "M2.250 6.750h11.500M5.250 1.750v1M10.750 1.750v1");
export const ChartNetwork = draw("ChartNetwork", { cx: 8, cy: 3.5, r: 1.75 }, { cx: 3.5, cy: 12.5, r: 1.75 }, { cx: 12.5, cy: 12.5, r: 1.75 }, "M7.200 5.100 4.300 10.900M8.800 5.100l2.900 5.800");
export const Check = draw("Check", "m3 8.250 3.250 3.250L13 4.500");
export const ChevronDown = draw("ChevronDown", "m5 6.500 3 3 3-3");
export const ChevronLeft = draw("ChevronLeft", "m9.500 5-3 3 3 3");
export const ChevronRight = draw("ChevronRight", "m6.500 5 3 3-3 3");
export const ChevronUp = draw("ChevronUp", "m5 9.500 3-3 3 3");
export const CircleAlert = draw("CircleAlert", { cx: 8, cy: 8, r: 6.25 }, "M8 4.750v3.500", { solid: true, cx: 8, cy: 11, r: 0.95 });
export const CircleX = draw("CircleX", { cx: 8, cy: 8, r: 6.25 }, "m6 6 4 4M10 6l-4 4");
export const Clock = draw("Clock", { cx: 8, cy: 8, r: 6.25 }, "M8 4.500V8l2.250 1.500");
export const Code = draw("Code", "M5 4 1.750 8 5 12M11 4l3.250 4L11 12");
export const Copy = draw("Copy", { x: 5.25, y: 5.25, width: 9, height: 9, rx: 2 }, "M10.750 5v-1.250a2 2 0 0 0-2-2h-5a2 2 0 0 0-2 2v5a2 2 0 0 0 2 2H5");
export const Download = draw("Download", "M8 1.750v8.750M4.250 6.750 8 10.500l3.750-3.750M2.250 14h11.500");
export const Eraser = draw("Eraser", "M6.250 13.750 2.350 9.850a2 2 0 0 1 0-2.850l4.400-4.400a2 2 0 0 1 2.850 0l3.550 3.550a2 2 0 0 1 0 2.850L8.400 13.750M4.600 4.750l6.400 6.400M6.250 13.750h7.500");
export const ExternalLink = draw("ExternalLink", "M9.750 1.750h4.500v4.500M14 2 7.750 8.250M6.250 2.750h-2a2 2 0 0 0-2 2v7a2 2 0 0 0 2 2h7a2 2 0 0 0 2-2v-2");
export const Eye = draw("Eye", "M1.750 8C3 5.150 5.300 3.500 8 3.500S13 5.150 14.250 8c-1.250 2.850-3.550 4.500-6.250 4.500S3 10.850 1.750 8Z", { cx: 8, cy: 8, r: 2 });
export const EyeOff = draw("EyeOff", "M4.150 4.800C3.150 5.550 2.350 6.650 1.750 8 3 10.850 5.300 12.500 8 12.500c1.050 0 2.050-.250 2.950-.700M6.750 3.600C7.150 3.550 7.550 3.500 8 3.500c2.700 0 5 1.650 6.250 4.500-.350.800-.800 1.500-1.300 2.100M2.250 2.250l11.500 11.500");
export const FileText = draw("FileText", "M9.250 1.750h-4.500a2 2 0 0 0-2 2v8.500a2 2 0 0 0 2 2h6.500a2 2 0 0 0 2-2v-6.500ZM9 2v2.750a1 1 0 0 0 1 1h3");
export const Folder = draw("Folder", "M1.750 4.750a2 2 0 0 1 2-2h2.400a2 2 0 0 1 1.500.700l.700.800h3.900a2 2 0 0 1 2 2v5.500a2 2 0 0 1-2 2h-8.500a2 2 0 0 1-2-2Z");
export const FolderMinus = draw("FolderMinus", "M1.750 4.750a2 2 0 0 1 2-2h2.400a2 2 0 0 1 1.500.700l.700.800h3.900a2 2 0 0 1 2 2v5.500a2 2 0 0 1-2 2h-8.500a2 2 0 0 1-2-2Z", "M6.250 9h3.500");
export const FolderPlus = draw("FolderPlus", "M1.750 4.750a2 2 0 0 1 2-2h2.400a2 2 0 0 1 1.500.700l.700.800h3.900a2 2 0 0 1 2 2v5.500a2 2 0 0 1-2 2h-8.500a2 2 0 0 1-2-2Z", "M8 7.250v3.500M6.250 9h3.500");
export const FolderSearch = draw("FolderSearch", "M6 13.750H3.750a2 2 0 0 1-2-2v-7a2 2 0 0 1 2-2h2.400a2 2 0 0 1 1.500.700l.700.800h3.900a2 2 0 0 1 2 2v.250", { cx: 10.5, cy: 10.5, r: 2.25 }, "m12.250 12.250 1.500 1.500");
export const GitPullRequest = draw("GitPullRequest", { cx: 4, cy: 3.5, r: 1.75 }, { cx: 4, cy: 12.5, r: 1.75 }, { cx: 12, cy: 12.5, r: 1.75 }, "M4 5.250v5.500M12 10.750V6a2.250 2.250 0 0 0-2.250-2.250H8M9.750 1.750l-2 2 2 2");
export const HardDrive = draw("HardDrive", "M1.750 9.250 3.900 4a2 2 0 0 1 1.850-1.250h4.500A2 2 0 0 1 12.100 4l2.150 5.250v2a2 2 0 0 1-2 2h-8.500a2 2 0 0 1-2-2ZM1.750 9.250h12.500", { solid: true, cx: 11.5, cy: 11.25, r: 0.8 });
export const Hash = draw("Hash", "M6.250 2.250 4.750 13.750M11.250 2.250 9.750 13.750M2.500 5.750H14M2 10.250h11.500");
export const History = draw("History", "M2.100 5.900A6.250 6.250 0 1 1 1.750 8.500M1.750 2.750V6H5M8 4.750V8l2.250 1.500");
export const Hourglass = draw("Hourglass", "M3.250 1.750h9.500M3.250 14.250h9.500M12 1.750v.6Q12 4.350 10.520 5.700L5.480 10.300Q4 11.650 4 13.650v.6M4 1.750v.6Q4 4.350 5.480 5.700l5.040 4.600Q12 11.650 12 13.650v.6");
export const ImageOff = draw("ImageOff", "M5.500 2.250h6.250a2 2 0 0 1 2 2v6.250M2.250 5.250v6.500a2 2 0 0 0 2 2h6.500M2.250 2.250l11.500 11.500", { solid: true, cx: 10.4, cy: 5.6, r: 0.95 });
export const Info = draw("Info", { cx: 8, cy: 8, r: 6.25 }, "M8 7.750V11", { solid: true, cx: 8, cy: 5, r: 0.95 });
export const Maximize2 = draw("Maximize2", "M9.750 1.750h4.500v4.500M6.250 14.250h-4.500v-4.500M14 2 9.500 6.500M2 14l4.500-4.500");
export const MessageSquare = draw("MessageSquare", "M3.750 2.250h8.500a2 2 0 0 1 2 2v5.500a2 2 0 0 1-2 2H8l-3.250 2.500v-2.500h-1a2 2 0 0 1-2-2v-5.500a2 2 0 0 1 2-2Z");
export const Minus = draw("Minus", "M3 8h10");
export const Monitor = draw("Monitor", { x: 1.75, y: 2.25, width: 12.5, height: 8.5, rx: 2 }, "M8 10.750v3M5.250 13.750h5.500");
export const MoreHorizontal = draw("MoreHorizontal", { solid: true, cx: 3.25, cy: 8, r: 1.25 }, { solid: true, cx: 8, cy: 8, r: 1.25 }, { solid: true, cx: 12.75, cy: 8, r: 1.25 });
export const PanelLeftOpen = draw("PanelLeftOpen", { x: 1.75, y: 2.25, width: 12.5, height: 11.5, rx: 2.5 }, "M5.750 2.250v11.500");
export const PanelRight = draw("PanelRight", { x: 1.75, y: 2.25, width: 12.5, height: 11.5, rx: 2.5 }, "M10.250 2.250v11.500");
export const Pencil = draw("Pencil", "M10.300 2.500a1.770 1.770 0 0 1 2.500 0l.700.700a1.770 1.770 0 0 1 0 2.500L6 13.200l-4 .800.800-4ZM8.750 4.050l3.200 3.200");
const pinHead = "M9.3 3a.85.85 0 0 1 1.2 0L13 5.5a.85.85 0 0 1 0 1.2l-2.5 2.5c-.8.8-.1 1.9-1.4 3.2L3.6 6.9c1.3-1.3 2.4-.6 3.2-1.4Z";
const pinPoint = "M6.35 9.65 2.8 13.2";
export const Pin = draw("Pin", pinHead, pinPoint);
export const PinFilled = draw("PinFilled", pinHead, { solid: true, d: "M8 4.3 9.7 2.6 13.4 6.3 11.7 8Z" }, pinPoint);
export const Play = draw("Play", "M4.250 3.200v9.600a.900.900 0 0 0 1.370.770l7.800-4.800a.900.900 0 0 0 0-1.540l-7.800-4.800a.900.900 0 0 0-1.370.770Z");
export const Plus = draw("Plus", "M8 3v10M3 8h10");
export const QrCode = draw("QrCode", { x: 1.75, y: 1.75, width: 4, height: 4, rx: 1 }, { x: 10.25, y: 1.75, width: 4, height: 4, rx: 1 }, { x: 1.75, y: 10.25, width: 4, height: 4, rx: 1 }, "M10.250 10.250h.010M14.250 10.250v.010M10.250 14.250h.010M12.250 12.250h2v2");
export const RefreshCw = draw("RefreshCw", "M13.900 6.200A6.250 6.250 0 0 0 2.600 4.850L1.750 6M1.750 2.500V6h3.500M2.100 9.800a6.250 6.250 0 0 0 11.300 1.350l.850-1.150M14.250 13.500V10h-3.500");
export const Search = draw("Search", { cx: 7, cy: 7, r: 5.25 }, "m10.900 10.900 3.350 3.350");
export const Settings = draw("Settings", "M6.400 2Q8 1.070 9.600 2L12.400 3.600Q14 4.530 14 6.390V9.610Q14 11.470 12.400 12.400L9.600 14Q8 14.930 6.400 14L3.600 12.400Q2 11.470 2 9.610V6.390Q2 4.530 3.600 3.600Z", { cx: 8, cy: 8, r: 2.25 });
export const Shield = draw("Shield", "M8 1.750 13.250 3.500v4.250c0 3.100-2.100 5.400-5.250 6.500-3.150-1.100-5.250-3.400-5.250-6.500V3.500Z");
export const SlidersHorizontal = draw("SlidersHorizontal", "M1.750 5h6M12 5h2.250M1.750 11h2.250M8.250 11h6", { cx: 9.9, cy: 5, r: 2 }, { cx: 6.1, cy: 11, r: 2 });
export const Smartphone = draw("Smartphone", { x: 4.25, y: 1.75, width: 7.5, height: 12.5, rx: 2 }, "M7.250 11.750h1.500");
export const Square = draw("Square", { x: 3.25, y: 3.25, width: 9.5, height: 9.5, rx: 2 });
export const Tablet = draw("Tablet", { x: 2.75, y: 1.75, width: 10.5, height: 12.5, rx: 2 }, "M7 11.750h2");
export const Terminal = draw("Terminal", { x: 1.75, y: 2.25, width: 12.5, height: 11.5, rx: 2.5 }, "m4.750 6 2 2-2 2M8.750 10h2.500");
export const Trash2 = draw("Trash2", "M2.250 4.250h11.500M6 4.250v-1a1.500 1.500 0 0 1 1.500-1.500h1a1.500 1.500 0 0 1 1.500 1.500v1M3.750 4.250l.550 8.150a2 2 0 0 0 2 1.850h3.400a2 2 0 0 0 2-1.850l.550-8.150M6.750 7.500v3.500M9.250 7.500v3.500");
export const User = draw("User", { cx: 8, cy: 5, r: 3.25 }, "M2.250 14.250c.5-2.700 2.800-4 5.750-4s5.250 1.300 5.750 4");
export const UserPen = draw("UserPen", { cx: 6.5, cy: 5, r: 3.25 }, "M1.750 14.250c.350-2.500 1.950-3.850 4.250-4M12.300 8.900a1 1 0 0 1 1.450 1.450L10.700 13.400l-2.200.600.600-2.200Z");
export const Video = draw("Video", { x: 1.75, y: 3.75, width: 8.5, height: 8.5, rx: 2 }, "m10.250 7.250 4-2.250v6l-4-2.250");
export const WifiOff = draw("WifiOff", "M1.750 6.750a8.900 8.900 0 0 1 2.500-1.750M7.750 4a8.900 8.900 0 0 1 6.500 2.750M4.250 9.600a5.500 5.500 0 0 1 2.500-1.450M2.250 2.250l11.500 11.500", { solid: true, cx: 7.5, cy: 12.75, r: 1 });
export const WorkGroupIcon = draw("WorkGroupIcon", "m8 2.750 6.250 3.250L8 9.250 1.750 6ZM1.750 10 8 13.250 14.250 10");
export const X = draw("X", "m4 4 8 8M12 4l-8 8");
