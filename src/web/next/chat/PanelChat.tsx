import type { ReactNode, Ref } from "react";
import { AreaRoot } from "../../ui/area.tsx";

/** A conversation in the right column. Its messages stand at the end, over the message box. */
export function PanelChat({ zone, box, children }: {
  /** Where files may be dropped. */
  zone: Ref<HTMLDivElement>;
  box: ReactNode;
  children: ReactNode;
}) {
  return (
    <AreaRoot area="chat">
      <div ref={zone} className="nc-chat">
        {children}
        <div className="nc-box-panel">{box}</div>
      </div>
    </AreaRoot>
  );
}
