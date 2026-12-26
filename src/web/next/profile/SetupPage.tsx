import type { Project } from "../../../shared/index.ts";
import { useSetupCommandEditor } from "../../components/ProjectGroups.tsx";
import { TargetButton } from "../../ui/button.tsx";
import { TargetTextarea } from "../../ui/input.tsx";
import { TargetPanel } from "../../ui/panel.tsx";
import { Strip } from "../../ui/strip.tsx";
import { useRegisterUnsaved } from "../../unsaved-guard.tsx";
import type { PageProps } from "./editing.ts";

export function SetupPage({ project, readOnly, ...page }: PageProps & { project: Project }) {
  const setup = useSetupCommandEditor(project);
  useRegisterUnsaved(setup.dirty);
  const error = setup.problem ?? setup.error?.text;
  return (
    <TargetPanel bodyRef={page.bodyRef} onClose={page.onClose} onBack={page.onBack} title="Worktree setup" mode="fill" strip={error && <Strip>{error}</Strip>}
      foot={!readOnly && <div className="flex justify-end gap-2 px-1">
        <TargetButton off={setup.saving || !setup.dirty} onClick={setup.cancel}>Cancel</TargetButton>
        <TargetButton kind="main" busy={setup.saving} off={!setup.canSave} onClick={setup.save}>Save</TargetButton>
      </div>}>
      <TargetTextarea aria-label="Setup command" fullHeight readOnly={readOnly || setup.saving}
        value={setup.text} placeholder="Setup command" onChange={e => setup.edit(e.target.value)} />
    </TargetPanel>
  );
}
