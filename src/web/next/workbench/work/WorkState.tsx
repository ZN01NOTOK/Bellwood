import { TargetButton } from "../../../ui/button.tsx";
import { LoadFailed } from "../../../ui/empty.tsx";
import { Loader } from "../../../ui/loader.tsx";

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

/** At the end of the rows where one more page did not come. The rows that are there stay. */
export function MoreFailed({ onRetry }: { onRetry: () => void }) {
  return (
    <div className="flex items-center justify-center gap-2 py-2">
      <p>Couldn’t load more</p>
      <TargetButton size="small" onClick={onRetry}>Try again</TargetButton>
    </div>
  );
}
