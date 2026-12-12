import { ArrowLeft, ChevronLeft, X } from "../ui/icons.ts";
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
import { InfoAction, SETTINGS_CLOSE, SettingsPageHeader, SettingsTopBar } from "./SettingsList.tsx";
import { VendorSyncDetailBody, VendorSyncDetailFooter, VendorSyncRescanAction } from "./VendorSyncSettings.tsx";

export type ActiveDetail =
  | { kind: "account"; id: number; item: ProviderStatusItem }
  | { kind: "signin"; id: number; item: ProviderStatusItem; returnToAccount: boolean }
  | { kind: "vendor-sync" };

export function detailLabelsOf(detail: ActiveDetail): {
  ariaLabel: string;
  splitTitle: string;
  splitBackLabel: string | null;
  drillBackLabel: string;
  drillTitle: string;
} {
  if (detail.kind === "vendor-sync") {
    return {
      ariaLabel: "Vendor sync",
      splitTitle: "Vendor sync",
      splitBackLabel: null,
      drillBackLabel: "Providers",
      drillTitle: "Vendor sync",
    };
  }
  if (detail.kind === "account") {
    return {
      ariaLabel: detail.item.label,
      splitTitle: detail.item.label,
      splitBackLabel: null,
      drillBackLabel: "Providers",
      drillTitle: detail.item.label,
    };
  }
  const isMultiTargetAdd = detail.returnToAccount && extractProviderAuthTargets(detail.item.authMethods) !== null;
  if (isMultiTargetAdd) {
    return {
      ariaLabel: `Add to ${detail.item.label}`,
      splitTitle: "Add",
      splitBackLabel: detail.item.label,
      drillBackLabel: detail.item.label,
      drillTitle: "Add",
    };
  }
  return {
    ariaLabel: `Sign in to ${detail.item.label}`,
    splitTitle: detail.returnToAccount ? "Sign in" : `Sign in to ${detail.item.label}`,
    splitBackLabel: detail.returnToAccount ? detail.item.label : null,
    drillBackLabel: detail.returnToAccount ? detail.item.label : "Providers",
    drillTitle: detail.returnToAccount ? "Sign in" : `Sign in to ${detail.item.label}`,
  };
}

function CloseSettingsButton({ onClose }: { onClose: () => void }) {
  return (
    <Button type="button" data-no-drag variant="ghost" size="icon" className={SETTINGS_CLOSE} aria-label="Close" onClick={onClose}>
      <X aria-hidden="true" />
    </Button>
  );
}

export function DesktopProvidersHeader({
  drillBackLabel,
  drillTitle,
  pageMeta,
  pageAction,
  action,
  onDrillBack,
  onClose,
}: {
  drillBackLabel: string | null;
  drillTitle: string | null;
  /** The ready count that shares the page title's baseline while the list shows. */
  pageMeta?: ReactNode;
  pageAction?: ReactNode;
  action?: ReactNode;
  onDrillBack: () => void;
  onClose?: () => void;
}) {
  const drilled = drillBackLabel !== null && drillTitle !== null;
  const close = onClose !== undefined && <CloseSettingsButton onClose={onClose} />;
  if (!drilled) {
    return (
      <SettingsPageHeader title="Providers" meta={pageMeta} close={close}>
        {pageAction}
      </SettingsPageHeader>
    );
  }
  return (
    <SettingsTopBar close={close}>
      <div className="providers-header flex min-w-0 flex-1 items-center gap-2">
        <button
          type="button"
          data-no-drag
          aria-label={drillBackLabel}
          title={drillBackLabel}
          className="info-action touch-target inline-flex min-w-0 max-w-44 shrink items-center gap-2"
          onClick={onDrillBack}
        >
          <ArrowLeft className="size-4 shrink-0" aria-hidden="true" />
          <span className="providers-header-crumb truncate">{drillBackLabel}</span>
        </button>
        <span aria-hidden="true" className="providers-header-crumb shrink-0 text-minor text-disabled-foreground">
          /
        </span>
        <h2
          title={drillTitle}
          className={cn("type-page-title text-foreground", drillBackLabel !== "Providers" ? "shrink-0 whitespace-nowrap" : "min-w-0 flex-1 truncate")}
        >
          {drillTitle}
        </h2>
      </div>
      {action}
    </SettingsTopBar>
  );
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

/** The detail column's own bar: same height and keyline as the list's bar, title on the detail column's gutter. */
function SplitDetailHeader({
  title,
  backLabel,
  action,
  onBack,
  onDone,
  onClose,
}: {
  title: string;
  backLabel: string | null;
  action?: ReactNode;
  onBack: () => void;
  onDone: () => void;
  onClose?: () => void;
}) {
  return (
    <SettingsTopBar close={onClose !== undefined && <CloseSettingsButton onClose={onClose} />}>
      <div className="flex min-w-0 flex-1 items-center gap-2">
        {backLabel !== null && (
          <>
            <button
              type="button"
              data-no-drag
              title={backLabel}
              className="info-action touch-target inline-flex min-w-0 max-w-40 shrink items-center gap-2"
              onClick={onBack}
            >
              <ArrowLeft className="size-4 shrink-0" aria-hidden="true" />
              <span className="truncate">{backLabel}</span>
            </button>
            <span aria-hidden="true" className="shrink-0 text-minor text-disabled-foreground">
              /
            </span>
          </>
        )}
        <h3
          title={title}
          className={cn(
            "type-page-title text-foreground",
            backLabel !== null ? "shrink-0 whitespace-nowrap" : "min-w-0 truncate",
          )}
        >
          {title}
        </h3>
      </div>
      {action}
      <InfoAction data-no-drag className="shrink-0" onClick={onDone}>
        Done
      </InfoAction>
    </SettingsTopBar>
  );
}

export function ProvidersDetailPane({
  activeDetail,
  labels,
  split,
  mobile,
  model,
  vendor,
  isSignInActive,
  onStepBack,
  onCloseDetail,
  onCloseSettings,
  onCompleteSignIn,
  onSwitchAccount,
  onCompleteAccountClose,
  onRegisterEscape,
}: {
  activeDetail: ActiveDetail;
  labels: ReturnType<typeof detailLabelsOf>;
  split: boolean;
  mobile: boolean;
  model: ProvidersSettingModel;
  vendor: VendorSyncModel;
  isSignInActive: (target: ProviderSheetTarget) => boolean;
  onStepBack: () => void;
  onCloseDetail: () => void;
  onCloseSettings?: () => void;
  onCompleteSignIn: (target: ProviderSheetTarget, returnToAccount: boolean) => void;
  onSwitchAccount: (target: ProviderSheetTarget) => void;
  onCompleteAccountClose: (target: ProviderSheetTarget) => void;
  onRegisterEscape: (handler: (() => boolean) | null) => void;
}) {
  return (
    <section
      aria-label={labels.ariaLabel}
      data-providers-detail={activeDetail.kind}
      className={cn(
        "flex min-h-0 min-w-0 flex-col overflow-hidden",
        mobile ? "bg-background" : "providers-detail",
        split ? "providers-split-detail" : "flex-1",
      )}
    >
      {split && (
        <SplitDetailHeader
          title={labels.splitTitle}
          backLabel={labels.splitBackLabel}
          action={activeDetail.kind === "vendor-sync" ? <VendorSyncRescanAction vendor={vendor} noDrag /> : undefined}
          onBack={onStepBack}
          onDone={onCloseDetail}
          onClose={onCloseSettings}
        />
      )}
      <div
        className={cn(
          "min-h-0 flex-1 overflow-x-hidden overflow-y-auto overscroll-y-contain",
          mobile
            ? cn("px-4 pt-2", activeDetail.kind === "vendor-sync" ? "pb-6" : "pb-[calc(var(--bottom-inset)+2rem)]")
            : "settings-scroll dialog-body-fade",
        )}
      >
        <div className={cn("info-list grid grid-cols-1 content-start", !mobile && "settings-col")}>
          {activeDetail.kind === "vendor-sync" ? (
            <VendorSyncDetailBody vendor={vendor} />
          ) : activeDetail.kind === "signin" ? (
            <ProviderSignInBody
              key={activeDetail.id}
              returnToAccount={activeDetail.returnToAccount}
              item={activeDetail.item}
              model={model}
              mobile={mobile}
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
        <VendorSyncDetailFooter vendor={vendor} mobile={mobile} onRegisterEscape={onRegisterEscape} />
      )}
    </section>
  );
}
