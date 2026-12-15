import { createContext, useContext } from "react";
import type { JellyColorId } from "../../shared/slimes.ts";
import { useUiTheme } from "../ui-theme.ts";
import { accentStyleOf } from "./palette.ts";

const AccentColor = createContext<JellyColorId | null>(null);
export const useAccentColor = () => useContext(AccentColor);

export function AccentScope({ color, children }: { color: JellyColorId | null; children: React.ReactNode }) {
  const carbon = useUiTheme() === "carbon";
  return (
    <div data-accent={color === null ? undefined : ""} className="contents" style={carbon || color === null ? undefined : accentStyleOf(color)}>
      <AccentColor.Provider value={color}>{children}</AccentColor.Provider>
    </div>
  );
}
