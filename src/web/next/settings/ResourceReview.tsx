import { useState } from "react";
import type { HeldResourceItem, ResourceDecisionAction } from "../../../shared/index.ts";
import { errorLine } from "../../format.ts";
import { discardDialogTitle, REASON_LABELS, resourceTarget } from "../../resource-labels.ts";
import type { UseResourcesModelResult } from "../../resources-model.ts";
import { Confirm } from "../../ui/confirm.tsx";

export function ResourceReview({ item, model, close }: { item: HeldResourceItem; model: UseResourcesModelResult; close: () => void }) {
  const [branch, setBranch] = useState(false);
  const [failed, setFailed] = useState<ResourceDecisionAction | null>(null);
  const { kind, targetKey, keptAt } = item;
  const decide = async (action: ResourceDecisionAction) => {
    const result = await model.decide({ kind, targetKey, action, ...(action === "discard" && branch ? { deleteBranch: true } : {}) });
    if (result) close();
    else setFailed(action);
  };
  const blocked = item.kind === "worktree" && item.discardBlocked;
  const orphan = item.reason === "orphaned_worktree";
  const stale = kind === "worktree" && failed === "discard";
  const reread = blocked || stale;
  const confirm = () => {
    if (stale || (blocked && !failed)) {
      close();
      model.refresh();
    } else void decide(failed ?? "discard");
  };
  const error = failed && model.actionError && errorLine(model.actionError);
  return (
    <Confirm id={kind + targetKey} open busy={model.decidingKey !== null} onClose={close}
      verb={reread ? "Refresh" : kind === "process" ? "Stop process" : "Delete"} stops={!reread}
      onConfirm={confirm}
      alternate={stale ? undefined : { label: keptAt === null ? "Keep" : "Unkeep", onClick: () => void decide(keptAt === null ? "keep" : "unkeep") }}
      error={stale ? null : error}
      {...(!reread && kind === "worktree" && item.branch ? { option: { label: "Also delete branch " + item.branch, checked: branch, onChange: setBranch } } : {})}
    >
      {stale ? error : <>
        {blocked ? "Could not verify workspace." : discardDialogTitle(item)} {item.label} ({resourceTarget(item, false)}).
        {!blocked && " " + REASON_LABELS[item.reason] + ". "}
        {orphan && "Stop any tools writing here. Deleting removes the entire folder. Sample entries include "}
        {item.samplePaths.join(", ")}{orphan && "."}
      </>}
    </Confirm>
  );
}
