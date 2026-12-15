import { isAgentVendor, type AgentVendor } from "../../shared/index.ts";
import { SOLID_COLOR_TOKENS } from "../../shared/ui-tokens.ts";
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

function escapeXml(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}

function unknownVendorMarkUrl(vendor: string): string {
  const initial = Array.from(vendor.trim())[0]?.toUpperCase() || "?";
  const bg = SOLID_COLOR_TOKENS["--foreground"];
  const fg = SOLID_COLOR_TOKENS["--background"];
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><rect width="24" height="24" rx="6" fill="${bg}"/><text x="12" y="12.5" text-anchor="middle" dominant-baseline="central" font-family="system-ui,-apple-system,sans-serif" font-size="14" font-weight="600" fill="${fg}">${escapeXml(initial)}</text></svg>`;
  return `data:image/svg+xml,${encodeURIComponent(svg)}`;
}

export function VendorMark({ vendor, className }: { vendor: AgentVendor | string; className?: string }) {
  const src = isAgentVendor(vendor) ? VENDOR_MARK_URLS[vendor] : unknownVendorMarkUrl(vendor);
  return <img data-vendor-mark={vendor} src={src} alt="" aria-hidden="true" draggable={false} className={cn("size-4 shrink-0", className)} />;
}
