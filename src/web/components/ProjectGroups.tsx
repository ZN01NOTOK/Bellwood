import { useState } from "react";
import { MAX_SETUP_COMMAND_BYTES, utf8Bytes, type Project, type ProjectId } from "../../shared/index.ts";
import { useReadMutation } from "../data-view.ts";
import { useClient } from "../device-scope.tsx";
import { errorText } from "../format.ts";
import { useLeaveCheck } from "../leave-checks.ts";
import { cn } from "../lib/utils.ts";
import { useHubQueryClient } from "../query-client.ts";
import { Button } from "../ui/button.tsx";
import { BusyIcon } from "../ui/status-glyphs.tsx";
import { Textarea } from "../ui/input.tsx";
import { InfoAction, RowError, SettingsGroup } from "./SettingsList.tsx";

function setupCommandProblem(text: string): string | null {
  if (text.includes("\0")) return "Setup command can't contain NUL characters";
  if (utf8Bytes(text) > MAX_SETUP_COMMAND_BYTES) return `Setup command must be ${MAX_SETUP_COMMAND_BYTES / 1024} KB or less`;
  return null;
}

const commandOf = (text: string): string | null => (text.trim() === "" ? null : text);

// The PUT reply can land before or after the project.updated echo, so keep whichever copy is newer.
function newerProject(live: Project, confirmed: Project | null): Project {
  return confirmed !== null && confirmed.id === live.id && confirmed.updatedAt >= live.updatedAt ? confirmed : live;
}

const setupCommandKey = (device: string | null, projectId: ProjectId) => ["project-command", device ?? "", projectId] as const;

export function useSetupCommandEditor(project: Project) {
  const client = useClient();
  const qc = useHubQueryClient();
  const [confirmed, setConfirmed] = useState<Project | null>(null);
  const [draft, setDraft] = useState<string | null>(null);
  const mutation = useReadMutation(
    {
      reads: () => setupCommandKey(client.device, project.id),
      send: async (command: string | null) => (await client.putProjectSetupCommand(project.id, command)).project,
      onSuccess: (next: Project, command: string | null) => {
        setConfirmed(next);
        setDraft((current) => (current !== null && commandOf(current) === command ? null : current));
      },
    },
    qc,
  );
  const saved = newerProject(project, confirmed).setupCommand;
  const text = draft ?? saved ?? "";
  if (draft !== null && draft === (saved ?? "") && !mutation.isPending) setDraft(null);
  const problem = setupCommandProblem(text);
  const dirty = draft !== null && draft !== (saved ?? "");
  useLeaveCheck("unsaved", dirty);
  const resetError = () => {
    if (mutation.isError) mutation.reset();
  };
  return {
    text,
    saved,
    dirty,
    problem,
    saving: mutation.isPending,
    error: mutation.error === null ? null : errorText(mutation.error),
    canSave: dirty && problem === null && !mutation.isPending,
    edit: (next: string) => {
      setDraft(next);
      resetError();
    },
    clear: () => setDraft(""),
    cancel: () => {
      setDraft(null);
      resetError();
    },
    save: () => {
      if (draft !== null) mutation.mutate(commandOf(draft));
    },
  };
}

function SetupActions({ setup }: { setup: ReturnType<typeof useSetupCommandEditor> }) {
  if (setup.dirty) {
    return (
      <span className="flex items-center gap-2">
        <Button size="sm" variant="ghost" disabled={setup.saving} onClick={setup.cancel}>
          Cancel
        </Button>
        <Button size="sm" disabled={!setup.canSave} onClick={setup.save}>
          {setup.saving && <BusyIcon aria-hidden="true" />}
          Save
        </Button>
      </span>
    );
  }
  if (setup.saved === null) return null;
  return (
    <InfoAction className="info-action-meta" onClick={setup.clear}>Clear</InfoAction>
  );
}

export function WorktreeSetupGroup({ project, readOnly, titled = true }: { project: Project; readOnly: boolean; titled?: boolean }) {
  const setup = useSetupCommandEditor(project);
  const problem = setup.problem ?? setup.error;
  return (
    <SettingsGroup {...(titled ? { title: "Worktree setup" } : { label: "Worktree setup" })} action={readOnly ? null : <SetupActions setup={setup} />}>
      <Textarea
        aria-label="Worktree setup"
        placeholder="No setup command"
        rows={1}
        readOnly={readOnly}
        spellCheck={false}
        autoCapitalize="none"
        autoCorrect="off"
        aria-invalid={setup.problem !== null || undefined}
        variant="bare"
        className={cn(
          "max-h-[60vh] min-h-0",
          setup.text !== "" && "type-code",
        )}
        value={setup.text}
        onChange={(e) => setup.edit(e.target.value)}
      />
      {problem !== null && <RowError error={problem} />}
    </SettingsGroup>
  );
}
