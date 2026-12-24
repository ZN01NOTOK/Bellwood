import { useState } from "react";
import type * as React from "react";
import { createRoot } from "react-dom/client";
import { AGENT_VENDORS, type AgentSetting, type AgentVendor, type ModelCatalog } from "../../shared/index.ts";
import { TargetModelButton } from "../components/Composer.tsx";
import { ModelPicker, type ModelPickerProps } from "../components/ModelPicker.tsx";
import { TargetSettingsRow } from "../components/SettingsList.tsx";
import { Chip } from "../ui/chip.tsx";
import { FormDialog, FormLine } from "../ui/form-dialog.tsx";
import "../styles.css";

const query = new URLSearchParams(location.search);
document.documentElement.dataset.uiTheme = query.get("theme") ?? "light";
document.documentElement.dataset.uiScale = query.get("scale") ?? "md";
const state = query.get("state");

const [FIRST, SECOND, THIRD] = AGENT_VENDORS;
const catalog = (vendor: AgentVendor, label: string, models: readonly string[], more: Partial<ModelCatalog> = {}): ModelCatalog => ({
  vendor, label, source: "vendor", availability: "available", defaultEfforts: null, defaultModel: models[0]!, defaultModelId: models[0]!, customModelExample: `${models[0]}-next`,
  models: models.map((id) => ({ id, label: id, description: null, efforts: null })),
  efforts: ["low", "medium", "high", "xhigh", "max"],
  effortLabels: { low: "Low", medium: "Medium", high: "High", xhigh: "XHigh", max: "Max" },
  ...(state === "loading" && { source: "bundled", probing: true }),
  ...more,
});
const CATALOGS = [
  catalog(FIRST, "Harbor", Array.from({ length: 16 }, (_, i) => `Model ${i + 1}`)),
  catalog(SECOND, "Meadow", ["Sol", "Astra"]),
  catalog(THIRD, "Summit", ["K3"], { availability: "signed_out" }),
];

const labelOf = (vendor?: AgentVendor) => CATALOGS.find((entry) => entry.vendor === vendor)?.label;

/** What the picker did, for the test to read. */
const log: string[] = [];
Object.assign(globalThis, { __picker: { log: () => [...log] } });

function Picker({ id, trigger, ...place }: Pick<ModelPickerProps, "id" | "side" | "align"> & { trigger: (name: string) => ModelPickerProps["trigger"] }) {
  const [open, setOpen] = useState(false);
  const [value, setValue] = useState<AgentSetting>({ vendor: FIRST, model: "Model 12", effort: "high" });
  const save = async (next: AgentSetting | null) => {
    log.push(`${id}: ${labelOf(next?.vendor)} ${next?.model} ${next?.effort}`);
    if (state === "refuse") throw new Error("Not saved: Too busy right now. Try again shortly");
    setValue(next!);
  };
  return (
    <ModelPicker id={id} {...place} open={open} onOpenChange={setOpen} trigger={trigger(value.model ?? "Default")} value={value} catalogs={CATALOGS} onSave={save}
      onSignIn={(vendor) => log.push(`sign in ${labelOf(vendor)}`)} onManageProviders={() => log.push("manage")}
      {...(state === "limit" && { unavailable: { [FIRST]: "Until 15:05" } })}
      {...(state === "working" && { note: "Applies after this turn" })}
      {...(state === "switching" && { switchingTo: SECOND })}
    />
  );
}

const PLACES: Record<string, React.ReactNode> = {
  chat: <div className="flex h-full flex-col items-center justify-end pb-8"><Picker id="chat" trigger={(name) => <TargetModelButton aria-label="Open the picker">{name}</TargetModelButton>} /></div>,
  profile: <div className="ml-auto w-92 pt-8"><Picker id="profile" side="bottom" trigger={(name) => <TargetSettingsRow label="Model" value={name} />} /></div>,
  create: (
    <FormDialog open title="New project manager" ready onClose={() => {}} onSubmit={() => {}}
      chips={<Picker id="create" trigger={(name) => <Chip aria-label="Open the picker">{name}</Chip>} />}>
      <FormLine label="Name" defaultValue="Billing" />
    </FormDialog>
  ),
};

createRoot(document.getElementById("root")!).render(
  <main className="h-screen" style={{ background: "var(--t-base)" }}>{PLACES[query.get("place") ?? "chat"]}</main>,
);
