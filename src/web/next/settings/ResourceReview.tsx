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
  return (
    <Confirm id={kind + targetKey} open busy={model.decidingKey !== null} onClose={close}
      verb={kind === "process" ? "Stop process" : "Delete"}
      onConfirm={() => void decide(failed ?? "discard")}
      alternate={{ label: keptAt === null ? "Keep" : "Unkeep", onClick: () => void decide(keptAt === null ? "keep" : "unkeep") }}
      error={failed && model.actionError && errorLine(model.actionError)}
      {...(kind === "worktree" && item.branch ? { option: { label: "Also delete branch " + item.branch, checked: branch, onChange: setBranch } } : {})}
    >
      {discardDialogTitle(item)} {item.label} ({resourceTarget(item, false)}). {REASON_LABELS[item.reason]} {item.samplePaths.join(", ")}
    </Confirm>
  );
}
