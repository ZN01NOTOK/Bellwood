import { fireEvent, render, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { GroupMember, TaskGroup } from "../../shared/task-groups.ts";
import type { WorkResult } from "../useWorkPage.ts";
import type { WorkAccess } from "../work-visit.ts";
import { Members, type DesktopProps } from "./WorkRecords.tsx";

const group = { id: 17, name: "Export" };

function member(over: Partial<GroupMember> & { taskGroup?: TaskGroup }): GroupMember {
  return {
    roleId: null,
    roleRevision: null,
    roleName: null,
    endedAt: null,
    purgedAt: null,
    activity: null,
    preparing: false,
    status: "open",
    ...over,
  } as unknown as GroupMember;
}

function listOf(items: GroupMember[]): WorkResult {
  return {
    first: { kind: "workers", total: items.length },
    pages: [{ kind: "workers", items }],
    more: false,
    newer: false,
    loading: false,
    failed: false,
    next: vi.fn(),
    previous: vi.fn(),
    retry: vi.fn(),
  } as unknown as WorkResult;
}

function propsWith(open: (target: unknown) => void): DesktopProps {
  return {
    workers: [],
    onOpenWorker: vi.fn(),
    access: { open } as unknown as WorkAccess,
  } as unknown as DesktopProps;
}

describe("Members search results", () => {
  it("keeps the group shortcut on a running Worker and drops it once the Worker has ended", () => {
    const open = vi.fn();
    const items = [
      member({ workerId: 1, conversationId: 101, title: "Live export", status: "open", taskGroup: group }),
      member({ workerId: 2, conversationId: 102, title: "Done export", status: "ended", endedAt: Date.UTC(2026, 10, 25, 12, 0), taskGroup: group }),
    ];
    render(<Members props={propsWith(open)} list={listOf(items)} label="Workers" />);
    const live = document.querySelector<HTMLElement>('[data-work-row="worker:1"]')!;
    const ended = document.querySelector<HTMLElement>('[data-work-row="worker:2"]')!;

    fireEvent.click(within(live).getByRole("button", { name: "G17" }));
    expect(open).toHaveBeenCalledWith({ view: "group", groupId: 17 });
    expect(ended.querySelector('[data-control="group"]')).toBeNull();
  });
});
