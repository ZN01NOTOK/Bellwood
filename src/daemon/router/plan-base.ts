import {
  LedgerRequestError,
  type PostRouterCommandRequest,
  type RouterAgentPlan,
  type RouterCommandAttachment,
} from "../../shared/index.ts";

/** Fields every plan write of one run carries: the request's own, kept through retries, and the id of the retry that started the run. */
export type PlanBase = Pick<RouterAgentPlan, "attachmentIds" | "attachments" | "target" | "bodyStart" | "routerOnly" | "retryId">;

export function planBaseOf(plan: RouterAgentPlan | null): PlanBase {
  return {
    ...(plan?.attachmentIds !== undefined && plan.attachmentIds.length > 0 ? { attachmentIds: plan.attachmentIds } : {}),
    ...(plan?.attachments !== undefined && plan.attachments.length > 0 ? { attachments: plan.attachments } : {}),
    ...(plan?.target !== undefined ? { target: plan.target } : {}),
    ...(plan?.bodyStart !== undefined ? { bodyStart: plan.bodyStart } : {}),
    ...(plan?.routerOnly === true ? { routerOnly: true } : {}),
  };
}

/**
 * Precondition: attachmentIds are the request's non-blank upload ids and attachments their resolved metadata.
 * Postcondition: returns the plan fields a new command keeps through retries, with only the target fields the request set.
 * Throws LedgerRequestError "invalid" when routerOnly comes with a direct target.
 */
export function planBaseOfRequest(
  input: PostRouterCommandRequest,
  attachmentIds: string[],
  attachments: RouterCommandAttachment[],
): PlanBase {
  const { target } = input;
  const routerOnly = input.routerOnly === true;
  if (routerOnly && target !== undefined) {
    throw new LedgerRequestError("invalid", "交给总助本身规划的指令不能再指定直送目标");
  }
  return {
    ...(attachmentIds.length > 0 ? { attachmentIds } : {}),
    ...(attachments.length > 0 ? { attachments } : {}),
    ...(target !== undefined
      ? {
          target: {
            ...(target.deviceId !== undefined ? { deviceId: target.deviceId } : {}),
            ...(target.pmId !== undefined ? { pmId: target.pmId } : {}),
            ...(target.projectId !== undefined ? { projectId: target.projectId } : {}),
          },
        }
      : {}),
    ...(routerOnly ? { routerOnly: true } : {}),
  };
}
