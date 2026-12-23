import { useEffect, useEffectEvent, useState, type RefObject } from "react";
import { readDropped } from "./upload.ts";

const carriesFiles = (event: DragEvent): boolean => Array.from(event.dataTransfer?.types ?? []).includes("Files");

/** Takes files dropped anywhere on `zone`, and says whether some are held over it now. `deliver` is null while nothing can be added. */
export function useFileDrop(zone: RefObject<HTMLElement | null>, deliver: Parameters<typeof readDropped>[1] | null): boolean {
  const [isOver, setOver] = useState(false);
  const takesFiles = deliver !== null;
  const drop = useEffectEvent((data: DataTransfer) => {
    if (deliver) readDropped(data, deliver);
  });
  useEffect(() => {
    const target = zone.current;
    if (!target || !takesFiles) return;
    const controller = new AbortController();
    const listen = (name: "dragenter" | "dragover" | "dragleave" | "drop", run: (event: DragEvent) => void) =>
      target.addEventListener(name, (event) => { if (carriesFiles(event)) run(event); }, { signal: controller.signal });
    // Entering a child fires before leaving the last one, so only leaving the latest one entered leaves the zone.
    let entered: EventTarget | null = null;
    listen("dragenter", (event) => {
      event.preventDefault();
      entered = event.target;
      setOver(true);
    });
    listen("dragover", (event) => {
      // The drop event never fires unless dragover is cancelled.
      event.preventDefault();
      if (event.dataTransfer) event.dataTransfer.dropEffect = "copy";
    });
    listen("dragleave", (event) => {
      if (event.target === entered) setOver(false);
    });
    listen("drop", (event) => {
      event.preventDefault();
      setOver(false);
      if (event.dataTransfer) drop(event.dataTransfer);
    });
    return () => {
      controller.abort();
      setOver(false);
    };
  }, [zone, takesFiles]);
  return isOver;
}
