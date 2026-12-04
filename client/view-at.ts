import { useSyncExternalStore } from "react";
import type { ViewAt } from "../shared/view-r";

/**
 * A chat card's target in the new workspace view (invariant 195): the card sets it, then opens the view; the reader
 * (client/view-r.tsx) picks the row and takes the target. A view that opens late still finds it, for `VIEW_AT_MS`.
 */
export const VIEW_AT_MS = 10_000;
type Pending = { at: ViewAt; when: number };
const pending = new Map<string, Pending>();
const listeners = new Set<() => void>();
const notify = () => { for (const l of listeners) l(); };

export function openViewAt(workspaceId: string, at: ViewAt): void { pending.set(workspaceId, { at, when: Date.now() }); notify(); }
export function takeViewAt(workspaceId: string, p: Pending): void { if (pending.get(workspaceId) === p) { pending.delete(workspaceId); notify(); } }
export function useViewAt(workspaceId: string): Pending | null {
  const p = useSyncExternalStore(l => { listeners.add(l); return () => { listeners.delete(l); }; }, () => pending.get(workspaceId) ?? null, () => null);
  return p && Date.now() - p.when < VIEW_AT_MS ? p : null;
}
