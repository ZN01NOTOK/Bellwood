import { StatusShimmer } from "./StatusShimmer.tsx";
import { useQuery } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type * as React from "react";
import {
  MEMORY_ENV_MAX_VARS,
  memoryOwnerKey,
  type MemoryEnvEntry,
  type MemoryOwner,
} from "../../shared/index.ts";
import { useReadEnded, useReadMutation } from "../data-view.ts";
import { useClient } from "../device-scope.tsx";
import { errorLine, type ErrorLike } from "../format.ts";
import { useAliveRef } from "../pm-persona.ts";
import { guardedQueryFn, useHubQueryClient } from "../query-client.ts";
import { useRegisterUnsaved } from "../unsaved-guard.tsx";
import {
  commitMemoryEnv,
  invalidateMemoryEnv,
  memoryEnvGenId,
  memoryEnvQueryKey,
  roleApiError,
  sameEnvEntries,
  sameEnvTarget,
  toEnvEntries,
  validateEnvDraft,
  type EnvDraftRow,
  type EnvTarget,
} from "../worker-roles-model.ts";
import { Button } from "../ui/button.tsx";
import { Check, Eye, EyeOff, Trash2 } from "../ui/icons.ts";
import { BusyIcon } from "../ui/status-glyphs.tsx";
import { Input } from "../ui/input.tsx";
import { InfoAction, RowError, SettingsGroup } from "./SettingsList.tsx";

const EMPTY_ENTRIES: readonly MemoryEnvEntry[] = [];

interface SaveEnvVars extends EnvTarget {
  readonly owner: MemoryOwner;
  readonly entries: MemoryEnvEntry[];
}

export interface MemoryEnvEditorProps {
  owner: MemoryOwner;
  readOnly: boolean;
  rev?: number;
  title?: string;
  titled?: boolean;
  onSaved?: (count: number) => void;
}

function EnvVarRow({
  row,
  revealed,
  readOnly,
  saving,
  error,
  inputRef,
  onChangeKey,
  onChangeValue,
  onToggleReveal,
  onRemove,
}: {
  row: EnvDraftRow;
  revealed: boolean;
  readOnly: boolean;
  saving: boolean;
  error: string | undefined;
  inputRef?: React.Ref<HTMLInputElement>;
  onChangeKey: (value: string) => void;
  onChangeValue: (value: string) => void;
  onToggleReveal: () => void;
  onRemove: () => void;
}) {
  const keyLabel = row.key.trim() || "variable";
  return (
    <li className="py-2">
      <div className="flex flex-wrap items-center gap-2">
        <Input
          ref={inputRef}
          type="text"
          value={row.key}
          disabled={readOnly || saving}
          aria-label="Variable name"
          aria-invalid={error !== undefined}
          placeholder="NAME"
          autoCapitalize="none"
          autoCorrect="off"
          spellCheck={false}
          onChange={(e) => onChangeKey(e.target.value)}
          className="h-8 min-w-32 flex-[1_1_9rem] font-mono type-row"
        />
        <div className="flex min-w-36 flex-[1.2_1_10rem] items-center gap-1">
          <Input
            type={revealed ? "text" : "password"}
            value={row.value}
            disabled={readOnly || saving}
            aria-label={`Value for ${keyLabel}`}
            placeholder="Value"
            autoComplete="new-password"
            autoCapitalize="none"
            autoCorrect="off"
            spellCheck={false}
            onChange={(e) => onChangeValue(e.target.value)}
            className="h-8 min-w-0 flex-1 font-mono type-row"
          />
          <Button
            type="button"
            variant="ghost"
            size="icon"
            aria-label={revealed ? `Hide value for ${keyLabel}` : `Show value for ${keyLabel}`}
            aria-pressed={revealed}
            title={revealed ? "Hide value" : "Show value"}
            onClick={onToggleReveal}
            className="touch-target shrink-0 text-muted-foreground hover:text-foreground pointer-coarse:size-11"
          >
            {revealed ? <EyeOff className="size-4" aria-hidden="true" /> : <Eye className="size-4" aria-hidden="true" />}
          </Button>
          {!readOnly && (
            <Button
              type="button"
              variant="ghost"
              size="icon"
              disabled={saving}
              aria-label={`Remove ${keyLabel}`}
              title="Remove variable"
              onClick={onRemove}
              className="touch-target shrink-0 text-muted-foreground hover:text-foreground pointer-coarse:size-11"
            >
              <Trash2 className="size-4" aria-hidden="true" />
            </Button>
          )}
        </div>
      </div>
      {error !== undefined && (
        <div className="mt-1">
          <RowError error={error} />
        </div>
      )}
    </li>
  );
}

export function MemoryEnvEditor({
  owner,
  readOnly,
  rev = 0,
  title = "Environment",
  titled = true,
  onSaved,
}: MemoryEnvEditorProps): React.ReactElement {
  const client = useClient();
  const qc = useHubQueryClient();
  const aliveRef = useAliveRef();
  const ownerKey = memoryOwnerKey(owner);
  const targetKey = `${client.device ?? ""}:${ownerKey}`;
  const activeTargetRef = useRef<EnvTarget>({ device: client.device, ownerKey });
  activeTargetRef.current = { device: client.device, ownerKey };
  const queryKey = useMemo(() => memoryEnvQueryKey(client.device, owner), [client.device, owner]);
  const genId = memoryEnvGenId(client.device, owner);
  const nextRowId = useRef(1);
  const focusRowId = useRef<string | null>(null);
  const keyInputRefs = useRef(new Map<string, HTMLInputElement>());

  const { data, error: loadError, isFetching, refetch } = useQuery(
    {
      queryKey,
      queryFn: guardedQueryFn(qc, genId, queryKey, () => client.fetchMemoryEnv(owner)),
      staleTime: 0,
      gcTime: 0,
    },
    qc,
  );

  const savedEntries = data?.entries ?? EMPTY_ENTRIES;
  const [trackedTarget, setTrackedTarget] = useState(targetKey);
  const [draftRows, setDraftRows] = useState<EnvDraftRow[] | null>(null);
  const [revealedIds, setRevealedIds] = useState<ReadonlySet<string>>(() => new Set());
  const [savedFeedback, setSavedFeedback] = useState(false);
  const [saveError, setSaveError] = useState<ErrorLike | null>(null);

  if (trackedTarget !== targetKey) {
    setTrackedTarget(targetKey);
    setDraftRows(null);
    setRevealedIds(new Set());
    setSavedFeedback(false);
    setSaveError(null);
  }

  const prevRev = useRef(rev);
  useEffect(() => {
    if (prevRev.current !== rev) {
      prevRev.current = rev;
      void invalidateMemoryEnv(qc, client.device, owner);
    }
  }, [rev, qc, client.device, owner]);

  // Clear revealed state if the editor unmounts so secrets do not persist across remounts.
  useEffect(() => () => setRevealedIds(new Set()), []);

  const savedRows = useMemo<EnvDraftRow[]>(
    () => savedEntries.map((entry, idx) => ({ id: `saved-${idx}-${entry.key}`, key: entry.key, value: entry.value })),
    [savedEntries],
  );
  const rows = draftRows ?? savedRows;
  const normalizedDraft = useMemo(() => toEnvEntries(rows), [rows]);
  const dirty = draftRows !== null && !sameEnvEntries(normalizedDraft, savedEntries);
  const validation = useMemo(() => validateEnvDraft(rows), [rows]);

  useRegisterUnsaved(dirty);

  useEffect(() => {
    const id = focusRowId.current;
    if (id === null) return;
    const input = keyInputRefs.current.get(id);
    if (input) {
      focusRowId.current = null;
      input.focus();
    }
  }, [rows]);

  const saveMutation = useReadMutation(
    {
      reads: (vars: SaveEnvVars) => memoryEnvQueryKey(vars.device, vars.owner),
      send: async (vars) => (await client.putMemoryEnv(vars.owner, { entries: vars.entries })).entries,
      store: (vars) => (nextEntries) => {
        if (aliveRef.current && sameEnvTarget(activeTargetRef.current, vars)) commitMemoryEnv(qc, vars.device, vars.owner, nextEntries);
        else void invalidateMemoryEnv(qc, vars.device, vars.owner);
      },
      onSuccess: (nextEntries, vars) => {
        if (!aliveRef.current || !sameEnvTarget(activeTargetRef.current, vars)) return;
        setDraftRows(null);
        setRevealedIds(new Set());
        setSaveError(null);
        setSavedFeedback(true);
        onSaved?.(nextEntries.length);
      },
      onError: (err, vars) => {
        if (!aliveRef.current || !sameEnvTarget(activeTargetRef.current, vars)) return;
        setSaveError(roleApiError(err));
      },
    },
    qc,
  );
  const saving =
    saveMutation.isPending &&
    saveMutation.variables !== undefined &&
    sameEnvTarget(activeTargetRef.current, saveMutation.variables);

  const editRows = useCallback(
    (updater: (current: readonly EnvDraftRow[]) => EnvDraftRow[]) => {
      setSavedFeedback(false);
      setSaveError(null);
      setDraftRows((prev) => updater(prev ?? savedRows));
    },
    [savedRows],
  );

  const handleAddRow = useCallback(() => {
    const id = `env-${nextRowId.current++}`;
    focusRowId.current = id;
    editRows((current) => [...current, { id, key: "", value: "" }]);
  }, [editRows]);

  const handleDiscard = useCallback(() => {
    setDraftRows(null);
    setRevealedIds(new Set());
    setSaveError(null);
    setSavedFeedback(false);
  }, []);

  // A draft starts from every saved value, so it may not outlive the right to read them.
  useReadEnded(qc, queryKey, handleDiscard);

  const toggleReveal = useCallback((id: string) => {
    setRevealedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }, []);

  const canAdd = !readOnly && rows.length < MEMORY_ENV_MAX_VARS && !saving;

  return (
    <SettingsGroup
      {...(titled ? { title } : {})}
      label={title}
      action={
        canAdd ? (
          <InfoAction
            onClick={handleAddRow}
            className="info-action-meta pointer-coarse:min-h-11 pointer-coarse:min-w-11 pointer-coarse:justify-end"
          >
            Add variable
          </InfoAction>
        ) : undefined
      }
    >
      {data === undefined && isFetching && (
        <div className="type-row flex items-center gap-2 py-4 text-muted-foreground">
          <StatusShimmer text="Loading…" />
        </div>
      )}
      {data === undefined && loadError && !isFetching && (
        <div className="flex items-center gap-3 py-3">
          <p role="alert" className="type-row text-danger">
            {errorLine(roleApiError(loadError))}
          </p>
          <InfoAction className="info-action-meta" onClick={() => void refetch()}>Retry</InfoAction>
        </div>
      )}
      {data !== undefined && (
        <>
          {rows.length === 0 ? (
            <p className="type-meta py-2 text-muted-foreground">No variables</p>
          ) : (
            <ul aria-label="Environment variables">
              {rows.map((row) => (
                <EnvVarRow
                  key={row.id}
                  row={row}
                  revealed={revealedIds.has(row.id)}
                  readOnly={readOnly}
                  saving={saving}
                  error={dirty || row.key !== "" || row.value !== "" ? validation.rowErrors[row.id] : undefined}
                  inputRef={(node) => {
                    if (node) keyInputRefs.current.set(row.id, node);
                    else keyInputRefs.current.delete(row.id);
                  }}
                  onChangeKey={(key) =>
                    editRows((current) => current.map((item) => (item.id === row.id ? { ...item, key } : item)))
                  }
                  onChangeValue={(value) =>
                    editRows((current) => current.map((item) => (item.id === row.id ? { ...item, value } : item)))
                  }
                  onToggleReveal={() => toggleReveal(row.id)}
                  onRemove={() => {
                    setRevealedIds((prev) => {
                      if (!prev.has(row.id)) return prev;
                      const next = new Set(prev);
                      next.delete(row.id);
                      return next;
                    });
                    editRows((current) => current.filter((item) => item.id !== row.id));
                  }}
                />
              ))}
            </ul>
          )}

          {validation.formError !== null && dirty && (
            <div className="mt-1">
              <RowError error={validation.formError} />
            </div>
          )}
          {saveError !== null && (
            <div className="mt-1">
              <RowError error={saveError} />
            </div>
          )}

          {dirty && !readOnly && (
            <div className="mt-2 flex items-center justify-end gap-2 pointer-coarse:gap-3">
              <Button type="button" variant="ghost" size="sm" disabled={saving} onClick={handleDiscard}>
                Discard
              </Button>
              <Button
                type="button"
                size="sm"
                disabled={!validation.valid || saving}
                onClick={() =>
                  saveMutation.mutate({ device: client.device, owner, ownerKey, entries: normalizedDraft })
                }
              >
                {saving && <BusyIcon aria-hidden="true" />}
                Save
              </Button>
            </div>
          )}

          {!dirty && savedFeedback && (
            <div role="status" className="type-meta mt-2 flex items-center gap-2 font-medium text-success">
              <Check className="size-4 shrink-0" aria-hidden="true" />
              Saved
            </div>
          )}
        </>
      )}
    </SettingsGroup>
  );
}
