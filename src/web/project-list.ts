import type { DeviceKey } from "./devices.ts";
import type { RailComputer } from "./rail-model.ts";
import type { ConversationEntry } from "./selectors.ts";

// Invariant: every entry of one computer lands in exactly one section, and sections keep the incoming order except pinned.

export interface ProjectListComputerSwitcher {
  computers: readonly RailComputer[];
  onSelectComputer: (key: DeviceKey) => void;
  onManageComputers: () => void;
}

export interface ProjectListSections {
  /** Oldest pin first, then pending pins in click order. */
  pinned: readonly ConversationEntry[];
  /** Every other unarchived entry, in the incoming order of most recent activity first. */
  active: readonly ConversationEntry[];
  /** Archived PMs, in the incoming order. */
  archived: readonly ConversationEntry[];
}

export interface PinPlacement {
  pinned: boolean;
  pinnedAt: number | null;
  order: number;
  locked: boolean;
}

const sectionsCache = new WeakMap<readonly ConversationEntry[], ProjectListSections>();

/** Postcondition: true when the entry's PM has a numeric pinnedAt and is not archived. */
export function isPinned(entry: ConversationEntry): boolean {
  return entry.pm !== null && entry.pm.archivedAt == null && typeof entry.pm.pinnedAt === "number" && Number.isFinite(entry.pm.pinnedAt);
}

// Only the unmodified sections can be shared with mobile.
export function projectListOf(entries: readonly ConversationEntry[], pins?: ReadonlyMap<number, PinPlacement>): ProjectListSections {
  const hit = pins ? undefined : sectionsCache.get(entries);
  if (hit !== undefined) return hit;

  const pinned: ConversationEntry[] = [];
  const active: ConversationEntry[] = [];
  const archived: ConversationEntry[] = [];

  for (const entry of entries) {
    if (entry.pm?.archivedAt != null) archived.push(entry);
    else if (entry.pm && (pins?.get(entry.pm.id)?.pinned ?? isPinned(entry))) pinned.push(entry);
    else active.push(entry);
  }

  pinned.sort((a, b) => {
    const left = pins?.get(a.pm!.id);
    const right = pins?.get(b.pm!.id);
    const x = left ? left.pinnedAt : a.pm!.pinnedAt;
    const y = right ? right.pinnedAt : b.pm!.pinnedAt;
    if (x == null || y == null) return x == null && y == null ? left!.order - right!.order : x == null ? 1 : -1;
    return x - y || a.pm!.id - b.pm!.id;
  });

  const sections: ProjectListSections = { pinned, active, archived };
  if (!pins) sectionsCache.set(entries, sections);
  return sections;
}

/**
 * Postcondition: keeps entries whose name or project name contains the trimmed query, ignoring case, in every section;
 * a blank query returns sections unchanged.
 */
export function filterProjectList(sections: ProjectListSections, query: string): ProjectListSections {
  const needle = query.trim().toLowerCase();
  if (needle === "") return sections;
  const matches = (entry: ConversationEntry): boolean =>
    entry.name.toLowerCase().includes(needle) || (entry.project?.name.toLowerCase().includes(needle) ?? false);
  return {
    pinned: sections.pinned.filter(matches),
    active: sections.active.filter(matches),
    archived: sections.archived.filter(matches),
  };
}
