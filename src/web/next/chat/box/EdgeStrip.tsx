import { Strip } from "../../../ui/strip.tsx";
import type { EdgeItem } from "./edge.ts";

/** The sentence on the top edge of the message box. `onFold` is for one whose cross does nothing else. */
export function EdgeStrip({ item: { id, text, title, isNews = false, action, dismiss }, onFold }: { item: EdgeItem; onFold?: () => void }) {
  return (
    <Strip
      id={id}
      role={isNews ? "status" : "alert"}
      {...(action ? { action: { label: action.label, busy: action.busy ?? false, onClick: action.run } } : {})}
      {...(dismiss ? { onDismiss: dismiss } : dismiss !== null && onFold ? { onDismiss: onFold } : {})}
    >
      <span title={title}>{text}</span>
    </Strip>
  );
}
