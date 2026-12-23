import { useCallback } from "react";
import { TargetButton } from "../../../ui/button.tsx";
import { Loader } from "../../../ui/loader.tsx";
import { Row } from "../../../ui/row.tsx";
import { useScrollArea } from "../../../ui/scroll-area.ts";
import { FileText, Folder } from "../../../ui/target-icons.ts";
import type { ScrollPosition } from "../../../use-kept-scroll.ts";
import { useListRows } from "../../../useListRows.ts";
import type { TreeRow } from "./tree.ts";

/** The lines of the tree or of a search. Only those near the view are drawn. */
export function FileRows({ rows, position, selectedKey, onSelect }: {
  rows: readonly TreeRow[];
  position: ScrollPosition;
  /** The file that was open last. */
  selectedKey: string | null;
  onSelect: (row: TreeRow) => void;
}) {
  const keyOf = useCallback((index: number) => rows[index]!.key, [rows]);
  const { scrollRef, listRef, rowRef, rows: drawn } = useListRows({ count: rows.length, keyOf, position, focusKey: selectedKey });
  const scroll = useScrollArea(scrollRef, "list");
  return (
    <div ref={scroll} className="flex-1 pb-3">
      <ul ref={listRef} aria-label="Files" className="relative">
        {drawn.map(({ index, key }) => {
          const row = rows[index]!;
          return (
            <li key={key} ref={rowRef(index)} className="absolute inset-x-0 top-0 flex">
              {Array.from({ length: row.depth * 2 }, (_, i) => <span key={i} className={i % 2 === 0 ? "basis-4" : "basis-2.5"} />)}
              <div className="min-w-1/2 flex-1">
                {row.kind === "note" ? <Row name={row.name} />
                : row.kind === "failed" ? (
                  <div className="flex items-center">
                    <div className="min-w-0"><Row name={row.name} /></div>
                    <div className="flex-none"><TargetButton size="small" busy={row.isBusy} onClick={() => onSelect(row)}>Try again</TargetButton></div>
                  </div>
                )
                : row.kind === "folder" ? <Row name={row.name} icon={Folder} aria-expanded={row.isOpen} end={row.isReading ? <Loader /> : null} onClick={() => onSelect(row)} />
                : <Row name={row.name} icon={FileText} selected={row.key === selectedKey} onClick={() => onSelect(row)} />}
              </div>
            </li>
          );
        })}
      </ul>
    </div>
  );
}
