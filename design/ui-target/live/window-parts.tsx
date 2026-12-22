import { useState, type ComponentProps, type ReactNode } from "react";
import { DEFAULT_CHOICE } from "../../../src/web/format.ts";
import { ModelPicker, type ModelPickerProps } from "../../../src/web/components/ModelPicker.tsx";
import type { AgentSetting, AgentVendor } from "../../../src/shared/index.ts";
import { TargetButton } from "../../../src/web/ui/button.tsx";
import { Chip } from "../../../src/web/ui/chip.tsx";
import { Confirm } from "../../../src/web/ui/confirm.tsx";
import { FormDialog, FormLine } from "../../../src/web/ui/form-dialog.tsx";
import { Menu, MenuChoice } from "../../../src/web/ui/menu.tsx";
import { Folder, Monitor } from "../../../src/web/ui/target-icons.ts";
import { CATALOGS, LOADING_CATALOGS, LONG_NAME, MEMORY } from "./data.ts";
import { Case, Part } from "./shell.tsx";

const nothing = () => {};
const OPUS: AgentSetting = { vendor: "claude", model: "opus", effort: "high" };

function OpenConfirm({ id, name, fails = false, ...props }: { id: string; name: string; fails?: boolean } & Pick<ComponentProps<typeof Confirm>, "verb" | "out" | "stops" | "children" | "option" | "busy" | "error">) {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const run = () => {
    setBusy(true);
    setTimeout(() => {
      setBusy(false);
      if (fails) setError("Not canceled, MacBook Pro didn’t answer.");
      else setOpen(false);
    }, 1200);
  };
  return (
    <>
      <TargetButton data-open={id} onClick={() => { setError(null); setOpen(true); }}>{name}</TargetButton>
      <Confirm {...props} open={open} busy={props.busy ?? busy} error={props.error ?? error} onConfirm={run} onClose={() => setOpen(false)} />
    </>
  );
}

export function ConfirmPart() {
  const [branch, setBranch] = useState(true);
  return (
    <Part id="confirm" name="确认 confirm" about="点一个按钮打开对应的情况。焦点先落在退路上，Esc 关掉后回到按钮；正在做的时候关不掉。">
      <Case name="每种情况"><div className="live-buttons">
        <OpenConfirm id="confirm-archive" name="归档" verb="Archive">Archive 星桥支付? Everything it’s running stops. You can bring it back for 7 days.</OpenConfirm>
        <OpenConfirm id="confirm-session" name="不是删除，蓝色" verb="New session" stops={false}>Start a new session? 星桥支付 hands over its notes first, and your chat stays.</OpenConfirm>
        <OpenConfirm id="confirm-delete" name="多一个开关" verb="Delete" option={{ label: "Delete the branch too", checked: branch, onChange: setBranch }}>Delete wt-4821? It’s 1.2 GB, and its branch was never merged.</OpenConfirm>
        <OpenConfirm id="confirm-fails" name="做了会失败" verb="Cancel it" out="Keep going" fails>Cancel 退款流程重构? The steps it hasn’t started won’t run.</OpenConfirm>
        <OpenConfirm id="confirm-error" name="已经失败" verb="Cancel it" out="Keep going" error="Not canceled, MacBook Pro didn’t answer.">Cancel 退款流程重构?</OpenConfirm>
        <OpenConfirm id="confirm-long" name="字很长" verb="Archive">{`Archive ${LONG_NAME}-with-a-very-long-name-that-never-ends? Everything it’s running stops, and the notes it has not handed over yet are kept with it. You can bring it back for 7 days.`}</OpenConfirm>
      </div></Case>
    </Part>
  );
}

function modelText(value: AgentSetting | null): string {
  if (value === null) return "Auto";
  const catalog = CATALOGS.find((entry) => entry.vendor === value.vendor);
  const model = value.model === null ? DEFAULT_CHOICE : (catalog?.models.find((entry) => entry.id === value.model)?.label ?? value.model);
  return [model, value.effort === null ? "" : (catalog?.effortLabels?.[value.effort] ?? value.effort)].filter(Boolean).join(" ");
}

function OpenForm({ id, name, start, title = "New project manager", stuck = false, error: given = null }: {
  id: string;
  name: string;
  start: { name: string; memory: string };
  title?: string;
  stuck?: boolean;
  error?: string | null;
}) {
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState(start);
  const [computer, setComputer] = useState("MacBook Pro");
  const [folder, setFolder] = useState(start.memory === "" ? "" : "pay-gateway");
  const [model, setModel] = useState<AgentSetting | null>(OPUS);
  const [picking, setPicking] = useState(false);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(given);
  const tooLong = [...draft.name.trim()].length > 40;
  const create = () => {
    setBusy(true);
    setFailed(null);
    if (stuck) return;
    setTimeout(() => {
      setBusy(false);
      setFailed("Not created, MacBook Pro didn’t answer");
    }, 1200);
  };
  return (
    <>
      <TargetButton data-open={id} onClick={() => { setDraft(start); setFailed(given); setBusy(false); setOpen(true); }}>{name}</TargetButton>
      <FormDialog
        open={open}
        title={title}
        ready={draft.name.trim() !== "" && !tooLong}
        busy={busy}
        error={tooLong ? "Keep the name under 40 characters" : failed}
        onSubmit={create}
        onClose={() => setOpen(false)}
        chips={(
          <>
            <Menu side="top" className="live-menu-240" trigger={<Chip icon={Monitor}>{computer}</Chip>}>
              {["MacBook Pro", "Studio Mac"].map((entry) => <MenuChoice key={entry} name={entry} checked={entry === computer} onSelect={() => setComputer(entry)} />)}
              <MenuChoice name="Tokyo Mini" end="Offline" checked={false} disabled onSelect={nothing} />
            </Menu>
            <Chip icon={Folder} onClick={() => setFolder(folder === "" ? "pay-gateway" : "")}>{folder || "Choose folder"}</Chip>
            <ModelPicker open={picking} onOpenChange={setPicking} align="start" trigger={<Chip>{modelText(model)}</Chip>} value={model} catalogs={CATALOGS} onSave={async (next) => setModel(next)} />
          </>
        )}
      >
        <FormLine label="Name" value={draft.name} onChange={(event) => setDraft({ ...draft, name: event.target.value })} />
        <FormLine label="Memory" tall value={draft.memory} onChange={(event) => setDraft({ ...draft, memory: event.target.value })} />
      </FormDialog>
    </>
  );
}

export function FormPart() {
  return (
    <Part id="form" name="新建窗口 form" about="填了名字 Create 才变蓝。在名字里按 Enter 也能创建，会失败一次，填的内容都留着。">
      <Case name="每种情况"><div className="live-buttons">
        <OpenForm id="form-empty" name="空的" start={{ name: "", memory: "" }} />
        <OpenForm id="form-filled" name="填好了" start={{ name: "星桥支付", memory: MEMORY }} />
        <OpenForm id="form-busy" name="点 Create 一直转" stuck start={{ name: "星桥支付", memory: MEMORY }} />
        <OpenForm id="form-failed" name="没建成" error="Not created, MacBook Pro didn’t answer" start={{ name: "星桥支付", memory: MEMORY }} />
        <OpenForm id="form-long" name="名字太长" start={{ name: LONG_NAME, memory: "" }} />
      </div></Case>
    </Part>
  );
}

type PickerCase = Partial<Omit<ModelPickerProps, "trigger" | "open" | "onOpenChange">> & { id: string; name: string; start?: AgentSetting | null; fails?: boolean; children?: ReactNode };

function OpenPicker({ id, name, start = OPUS, fails = false, ...props }: PickerCase) {
  const [open, setOpen] = useState(false);
  const [value, setValue] = useState<AgentSetting | null>(start);
  const [catalogs, setCatalogs] = useState(props.catalogs ?? CATALOGS);
  const signIn = (vendor: AgentVendor) => setCatalogs(catalogs.map((entry) => (entry.vendor === vendor ? { ...entry, availability: "available" as const } : entry)));
  const save = async (next: AgentSetting | null) => {
    await new Promise((done) => setTimeout(done, 1000));
    if (fails) throw new Error("Not saved, MacBook Pro didn’t answer");
    setValue(next);
  };
  return (
    <div>
      <p style={{ marginBottom: "0.5rem" }}>{name}</p>
      <ModelPicker onManageProviders={nothing} side="bottom" align="start" {...props} open={open} onOpenChange={setOpen} trigger={<Chip data-open={id}>{modelText(value)}</Chip>} value={value} catalogs={catalogs} onSave={save} onSignIn={signIn} />
    </div>
  );
}

export function PickerPart() {
  return (
    <Part id="model-picker" name="选模型 modelPicker" about="点服务商的名字换服务商；强度可以点圆点，也可以用左右键；按 Save 才生效，点外面或 Esc 就当没改。">
      <Case name="每种情况"><div className="live-buttons" style={{ gap: "1.5rem 2rem" }}>
        <OpenPicker id="picker" name="平时" />
        <OpenPicker id="picker-custom" name="自己填的名字" start={{ vendor: "claude", model: "claude-opus-5-5", effort: "high" }} />
        <OpenPicker id="picker-signin" name="没登录" start={{ vendor: "kimi", model: null, effort: null }} />
        <OpenPicker id="picker-working" name="正在干活时换" note="Applies after this turn" />
        <OpenPicker id="picker-switching" name="已经在等着换" switchingTo="codex" />
        <OpenPicker id="picker-quota" name="有一家额度用完" start={{ vendor: "codex", model: "gpt-6.1-sol", effort: "high" }} unavailable={{ codex: "Until 15:05" }} />
        <OpenPicker id="picker-auto" name="Router，可以选 Auto" auto start={null} />
        <OpenPicker id="picker-loading" name="还在读有哪些模型" catalogs={LOADING_CATALOGS} />
        <OpenPicker id="picker-fails" name="保存会失败" fails />
      </div></Case>
    </Part>
  );
}
