import { isAgentVendor, type AgentVendor } from "../../shared/index.ts";
import claudeUrl from "../assets/vendor-marks/claude.svg";
import agyUrl from "../assets/vendor-marks/agy.svg";
import codexUrl from "../assets/vendor-marks/codex.svg";
import cursorUrl from "../assets/vendor-marks/cursor.svg";
import deepseekUrl from "../assets/vendor-marks/deepseek.svg";
import kimiUrl from "../assets/vendor-marks/kimi.svg";
import opencodeUrl from "../assets/vendor-marks/opencode.svg";
import piUrl from "../assets/vendor-marks/pi.svg";
import { cn } from "../lib/utils.ts";

export const VENDOR_MARK_URLS = {
  claude: claudeUrl,
  agy: agyUrl,
  codex: codexUrl,
  cursor: cursorUrl,
  deepseek: deepseekUrl,
  kimi: kimiUrl,
  opencode: opencodeUrl,
  pi: piUrl,
} satisfies Record<AgentVendor, string>;

export function VendorMark({ vendor, className }: { vendor: AgentVendor | string; className?: string }) {
  if (!isAgentVendor(vendor)) {
    return (
      <span className={cn("inline-flex size-4 shrink-0 items-center justify-center rounded-xs bg-foreground text-xs font-semibold text-background", className)} aria-hidden="true">
        {vendor.slice(0, 1).toUpperCase() || "?"}
      </span>
    );
  }
  return <img src={VENDOR_MARK_URLS[vendor]} alt="" aria-hidden="true" draggable={false} className={cn("size-4 shrink-0", className)} />;
}
