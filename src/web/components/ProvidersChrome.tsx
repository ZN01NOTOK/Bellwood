import { ChevronLeft } from "../ui/icons.ts";
import type { ReactNode } from "react";
import type { ProviderStatusItem } from "../../shared/index.ts";
import { cn } from "../lib/utils.ts";
import type { ProviderSheetTarget } from "../settings-drafts.ts";
import {
  extractProviderAuthTargets,
  type ProvidersSettingModel,
  type VendorSyncModel,
} from "../settings-model.ts";
import { Button } from "../ui/button.tsx";
import { ProviderAccountBody, ProviderSignInBody } from "./ProviderDetailPanels.tsx";
import { VendorSyncDetailBody, VendorSyncDetailFooter } from "./VendorSyncSettings.tsx";

export type ActiveDetail =
  | { kind: "account"; id: number; item: ProviderStatusItem }
  | { kind: "signin"; id: number; item: ProviderStatusItem; returnToAccount: boolean }
  | { kind: "vendor-sync" };

export function detailLabelsOf(detail: ActiveDetail): {
  ariaLabel: string;
  drillBackLabel: string;
  drillTitle: string;
} {
  if (detail.kind === "vendor-sync") {
    return {
      ariaLabel: "Vendor sync",
      drillBackLabel: "Providers",
      drillTitle: "Vendor sync",
    };
  }
  if (detail.kind === "account") {
    return {
      ariaLabel: detail.item.label,
      drillBackLabel: "Providers",
      drillTitle: detail.item.label,
    };
  }
  const isMultiTargetAdd = detail.returnToAccount && extractProviderAuthTargets(detail.item.authMethods) !== null;
  if (isMultiTargetAdd) {
    return {
      ariaLabel: `Add to ${detail.item.label}`,
      drillBackLabel: detail.item.label,
      drillTitle: "Add",
    };
  }
  return {
    ariaLabel: `Sign in to ${detail.item.label}`,
    drillBackLabel: detail.returnToAccount ? detail.item.label : "Providers",
    drillTitle: detail.returnToAccount ? "Sign in" : `Sign in to ${detail.item.label}`,
  };
}

export function MobileProvidersHeader({
  backLabel,
  title,
  drilled,
  preserveTitle = false,
  action,
  onBack,
}: {
  backLabel: string;
  title: string;
  drilled: boolean;
  preserveTitle?: boolean;
  action?: ReactNode;
  onBack?: () => void;
}) {
  if (!drilled) {
    return (
      <header className="grid h-14 shrink-0 grid-cols-[minmax(0,1fr)_minmax(0,auto)_minmax(0,1fr)] items-center gap-1 border-b border-border px-2">
        <div className="min-w-0 max-w-full justify-self-start">
          <Button
            type="button"
            variant="ghost"
            title={backLabel}
            className="min-w-0 max-w-full gap-1 px-2 text-body font-normal"
            onClick={onBack ?? (() => {})}
          >
            <ChevronLeft className="size-4 shrink-0" aria-hidden="true" />
            <span className="truncate">{backLabel}</span>
          </Button>
        </div>
        <h1 title={title} className="min-w-0 truncate text-center text-title font-semibold">
          {title}
        </h1>
        <div aria-hidden="true" />
      </header>
    );
  }
  return (
    <header className="flex h-14 min-w-0 shrink-0 items-center gap-2 border-b border-border pr-4 pl-2">
      <Button
        type="button"
        variant="ghost"
        title={backLabel}
        className={cn(
          "min-w-0 shrink gap-1 px-2 text-body font-normal text-muted-foreground hover:text-foreground",
          !preserveTitle && "max-w-[44%]",
        )}
        onClick={onBack ?? (() => {})}
      >
        <ChevronLeft className="size-4 shrink-0" aria-hidden="true" />
        <span className="truncate">{backLabel}</span>
      </Button>
      <h1
        title={title}
        className={cn(
          "min-w-0 truncate text-title font-semibold",
          preserveTitle ? "shrink-0 whitespace-nowrap" : "flex-1",
        )}
      >
        {title}
      </h1>
      {action !== undefined && <span className="ml-auto shrink-0">{action}</span>}
    </header>
  );
}

export function ProvidersDetailPane({
  activeDetail,
  labels,
  mobile,
  model,
  vendor,
  isSignInActive,
  onCompleteSignIn,
  onSwitchAccount,
  onCompleteAccountClose,
  onRegisterEscape,
}: {
  activeDetail: ActiveDetail;
  labels: ReturnType<typeof detailLabelsOf>;
  mobile: boolean;
  model: ProvidersSettingModel;
  vendor: VendorSyncModel;
  isSignInActive: (target: ProviderSheetTarget) => boolean;
  onCompleteSignIn: (target: ProviderSheetTarget, returnToAccount: boolean) => void;
  onSwitchAccount: (target: ProviderSheetTarget) => void;
  onCompleteAccountClose: (target: ProviderSheetTarget) => void;
  onRegisterEscape: (handler: (() => boolean) | null) => void;
}) {
  return (
    <section
      aria-label={labels.ariaLabel}
      data-providers-detail={activeDetail.kind}
      className="flex min-h-0 min-w-0 flex-col overflow-hidden flex-1"
    >
      <div
        className={cn(
          "min-h-0 flex-1 overflow-x-hidden overflow-y-auto overscroll-y-contain",
          cn("px-4 pt-2", activeDetail.kind === "vendor-sync" ? "pb-6" : "pb-[calc(var(--bottom-inset)+2rem)]"),
        )}
      >
        <div className="info-list grid grid-cols-1 content-start">
          {activeDetail.kind === "vendor-sync" ? (
            <VendorSyncDetailBody vendor={vendor} />
          ) : activeDetail.kind === "signin" ? (
            <ProviderSignInBody
              key={activeDetail.id}
              returnToAccount={activeDetail.returnToAccount}
              item={activeDetail.item}
              model={model}
              isActive={() =>
                isSignInActive({ id: activeDetail.id, deviceKey: model.deviceKey, vendor: activeDetail.item.vendor, mode: "signin" })
              }
              onDone={() =>
                onCompleteSignIn({ id: activeDetail.id, deviceKey: model.deviceKey, vendor: activeDetail.item.vendor }, activeDetail.returnToAccount)
              }
            />
          ) : (
            <ProviderAccountBody
              key={activeDetail.id}
              item={activeDetail.item}
              model={model}
              onSwitchAccount={() =>
                onSwitchAccount({ id: activeDetail.id, deviceKey: model.deviceKey, vendor: activeDetail.item.vendor, mode: "account" })
              }
              onClose={() => onCompleteAccountClose({ id: activeDetail.id, deviceKey: model.deviceKey, vendor: activeDetail.item.vendor })}
              onRegisterEscape={onRegisterEscape}
            />
          )}
        </div>
      </div>
      {activeDetail.kind === "vendor-sync" && (
        <VendorSyncDetailFooter vendor={vendor} mobile={mobile} />
      )}
    </section>
  );
}
