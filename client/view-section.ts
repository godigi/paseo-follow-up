// "Open this workspace's view at a section" (invariant 196): the one entry every caller uses (a timeline item, a daily
// brief line, a toast). The request waits here until that workspace's view draws, which scrolls the section's column
// to it (and, for the work card, shows the named tab), then clears it. A view already on screen reacts at once.
import { useSyncExternalStore } from "react";
import type { CardKey } from "../shared/workspace-layout";
import type { WorkTab } from "./work-tabs";

export type ViewTarget = { section: CardKey; /** With `section: "work"`: which tab to show. */ tab?: WorkTab };

const pending = new Map<string, ViewTarget>();
const listeners = new Set<() => void>();
const notify = () => { for (const l of listeners) l(); };

/** Asks the workspace's view to show `target` the next time it draws (or now, if it is on screen). */
export function requestViewSection(workspaceId: string, target: ViewTarget): void {
  pending.set(workspaceId, target); notify();
}

/**
 * The stable entry: open the workspace's view (`open`, the host's openView/openPanel) at a section, e.g.
 * `openViewAt(openView, id, { section: "needs" })` or `{ section: "work", tab: "activity" }`.
 */
export function openViewAt(open: ((workspaceId: string) => void) | undefined, workspaceId: string, target: ViewTarget): void {
  requestViewSection(workspaceId, target);
  open?.(workspaceId);
}

/** The view's side: the pending target for this workspace, and `done` once it has been shown. */
export function useViewSection(workspaceId: string): [ViewTarget | null, () => void] {
  const target = useSyncExternalStore(subscribe, () => pending.get(workspaceId) ?? null, () => null);
  return [target, () => { if (pending.delete(workspaceId)) notify(); }];
}

function subscribe(listener: () => void): () => void { listeners.add(listener); return () => { listeners.delete(listener); }; }
