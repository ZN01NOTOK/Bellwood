import { useState } from "react";
import type { MdNode, PersonaChange, PersonaChangeId, PersonaView, PmId } from "../../../shared/index.ts";
import { ApiError } from "../../client.ts";
import { useReadMutation } from "../../data-view.ts";
import { useClient } from "../../device-scope.tsx";
import { personaQueryKey } from "../../pm-persona.ts";
import { useHubQueryClient } from "../../query-client.ts";
import { completedDayLabel } from "../../work-panel-model.ts";
import { failure } from "./home-model.ts";

export interface HistoryDay {
  readonly label: string;
  readonly changes: readonly PersonaChange[];
}

const dayOf = (ms: number): number => {
  const at = new Date(ms);
  return new Date(at.getFullYear(), at.getMonth(), at.getDate()).getTime();
};

/** Splits the changes by day and keeps the order they came in. */
export function historyDays(changes: readonly PersonaChange[], now: number): readonly HistoryDay[] {
  const days: { day: number; label: string; changes: PersonaChange[] }[] = [];
  for (const change of changes) {
    const day = dayOf(change.createdAt);
    const last = days.at(-1);
    if (last?.day === day) last.changes.push(change);
    else {
      const name = completedDayLabel(day, now);
      const year = new Date(day).getFullYear();
      days.push({ day, label: name === "Yesterday" || year === new Date(now).getFullYear() ? name : `${name}, ${year}`, changes: [change] });
    }
  }
  return days;
}

const linesOf = (block: string): MdNode[] =>
  block.split("\n").flatMap((line, i): MdNode[] => {
    // Spaces at the start of a line would collapse.
    const text: MdNode = { type: "text", value: line.replace(/^[ \t]+/, (space) => space.replaceAll("\t", "    ").replaceAll(" ", "\u00a0")) };
    return i === 0 ? [text] : [{ type: "break" }, text];
  });

/** Shows Markdown as it was written, so that a change in its marks can be seen and no picture or link in it loads. */
function remarkAsWritten() {
  return (tree: MdNode, file: { toString(): string }): void => {
    const blocks = file.toString().replace(/\r\n?/g, "\n").split(/\n(?:[ \t]*\n)+/).filter((block) => block.trim() !== "");
    tree.children = blocks.map((block): MdNode => ({ type: "paragraph", children: linesOf(block) }));
  };
}

export const AS_WRITTEN = [remarkAsWritten];

/** Undoes one change. Only the latest one can go, so a refusal or a lost answer reads the list again. */
export function useUndo(pmId: PmId, changes: readonly PersonaChange[], store: (persona: PersonaView) => void, reload: () => void) {
  const client = useClient();
  const { mutate, isPending, variables, error } = useReadMutation(
    {
      reads: () => personaQueryKey(client.device, pmId),
      store: () => store,
      send: async (id: PersonaChangeId) => (await client.postRevertPersonaChange(id)).persona,
      onError: reload,
    },
    useHubQueryClient(),
  );
  /** What went wrong last time, while the next try runs. */
  const [kept, setKept] = useState<string | null>(null);
  const [isDismissed, setDismissed] = useState(false);
  const isRefused = error instanceof ApiError && error.status === 409;
  const sentence = isRefused ? "Couldn’t undo: Only the latest change can be undone" : error !== null ? failure("Couldn’t undo", error) : isPending ? kept : null;
  // The computer can have done it although the answer got lost.
  const isDone = changes.some(({ revertOf }) => revertOf !== null && revertOf === variables);
  const problem = isDismissed || isDone ? null : sentence;
  return {
    /** The change that the last press was about. */
    tried: variables ?? null,
    isPending,
    problem,
    undo: (id: PersonaChangeId) => {
      setKept(problem);
      setDismissed(false);
      mutate(id);
    },
    dismiss: () => setDismissed(true),
  };
}
