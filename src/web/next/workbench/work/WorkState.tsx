import { useState } from "react";
import type { ReactNode } from "react";
import type { WorkResult } from "../../../data-view.ts";
import { LoadFailed } from "../../../ui/empty.tsx";
import { Loader } from "../../../ui/loader.tsx";
import { FailedRow } from "../../../ui/row.tsx";

/** In place of rows that were never read. A computer that is away cannot be asked again, so only its name is left. */
export function WorkUnread({ online, deviceName, failed, onRetry }: {
  online: boolean;
  deviceName: string;
  /** What could not be read, or null while it is on its way. */
  failed: string | null;
  /** Left out when another try cannot change the answer. */
  onRetry?: (() => void) | undefined;
}) {
  if (!online) return <LoadFailed>Can’t load work from {deviceName}</LoadFailed>;
  return failed === null ? <Loader size="page" /> : <LoadFailed onRetry={onRetry}>{failed}</LoadFailed>;
}

/** At the end of the rows where one more page did not come. It stays through another try, and so do the rows that are there. */
export function MoreFailed({ list, side, children }: {
  list: Pick<WorkResult, "failure" | "loading" | "retry">;
  side: "next" | "previous";
  /** What stands here while nothing has failed. */
  children?: ReactNode;
}) {
  const { failure, loading, retry } = list;
  const [hasFailed, setHasFailed] = useState(failure === side);
  // A list says what failed only while nothing is on its way.
  const isFailed = failure === side || (hasFailed && failure === null && loading);
  if (hasFailed !== isFailed) setHasFailed(isFailed);
  return isFailed ? <FailedRow name="Couldn’t load more" busy={loading} onRetry={retry} /> : children;
}
