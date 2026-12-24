import { useCopyFeedback } from "../../../copy-feedback.tsx";
import { TargetIconButton } from "../../../ui/button.tsx";
import { Check, Copy } from "../../../ui/target-icons.ts";

/** Copies one text. When that fails it says so and can be pressed again. */
export function CopyText({ text }: { text: string }) {
  const { copied, failed, copy } = useCopyFeedback(undefined, "fallback-restore-focus");
  return (
    <>
      <TargetIconButton quiet aria-label={copied ? "Copied" : "Copy"} onClick={() => copy(text)}>{copied ? <Check /> : <Copy />}</TargetIconButton>
      <span aria-live="polite">{failed && "Couldn’t copy"}</span>
    </>
  );
}
