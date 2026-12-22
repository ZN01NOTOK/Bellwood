import { createContext, useContext } from "react";
import type * as React from "react";
import type { UI_AREAS } from "../../shared/ui-target.ts";

export type UiArea = keyof typeof UI_AREAS;

const AreaContext = createContext<UiArea | null>(null);

/** The root of one area of the new desktop. The layout.css of the area and every popup opened in it start from this mark. */
export function AreaRoot({ area, children }: { area: UiArea; children: React.ReactNode }) {
  return (
    <AreaContext value={area}>
      <div className="t-area" data-look="new" data-area={area}>{children}</div>
    </AreaContext>
  );
}

/** The mark for the outermost element of a popup, which is drawn at the end of the page and has no area above it. */
export function useAreaMark(): { "data-look"?: "new"; "data-area"?: UiArea } {
  const area = useContext(AreaContext);
  return area === null ? {} : { "data-look": "new", "data-area": area };
}
