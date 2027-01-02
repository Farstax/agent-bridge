import type { DeskSnapshot } from "./types";

/**
 * In-memory view of Workspaces already opened in this page (#1458). Switching
 * remounts Desk from this view without a full navigation; the first snapshot
 * poll and history load still revalidate it. It never touches storage, so any
 * full navigation, sign-out or identity change discards it.
 */
export interface WorkspaceView { deskStatus: string; snapshot: DeskSnapshot | null }

const MAX_VIEWS = 6;
const views = new Map<string, WorkspaceView>();

/** Optimistic and approval rows belong to a live prompt stream that does not survive a switch. */
function settledCopy(snapshot: DeskSnapshot): DeskSnapshot {
  return { ...snapshot, workstreams: snapshot.workstreams.map((item) => ({
    ...item,
    messages: item.messages.filter((message) => message.role !== "approval" && !message.id.startsWith("user-")),
  })) };
}

export function rememberWorkspaceView(workspaceId: string, view: WorkspaceView): void {
  views.delete(workspaceId);
  views.set(workspaceId, { deskStatus: view.deskStatus, snapshot: view.snapshot && settledCopy(view.snapshot) });
  while (views.size > MAX_VIEWS) views.delete(views.keys().next().value as string);
}

export function recallWorkspaceView(workspaceId: string): WorkspaceView | undefined {
  return views.get(workspaceId);
}

/** Drop one Workspace after an authorization failure, or everything when the session is gone. */
export function forgetWorkspaceViews(workspaceId?: string): void {
  if (workspaceId === undefined) views.clear(); else views.delete(workspaceId);
}
