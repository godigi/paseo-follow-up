import type { PendingRemoval, Restore } from "../shared/optimistic-removals";

/**
 * What the developer removed that the client's copy may still show (every-remove-is-instant, invariant 202). Every
 * surface reads its workspaces through this store's overlay (`withPendingRemovals`, applied by the live store and
 * useWorkspace beside the answers in flight), so a removed card or a dismissed Needs-you item is gone everywhere on the
 * click. A reply confirms it (kept until the client's copy shows it gone, so nothing flickers back, at most
 * `CONFIRMED_KEEP_MS`); a refusal drops it, so the item is back and the caller's toast says why. Memory only: a reload
 * reads the server's copy, which has the removal or doesn't. Undo uses the same entries (`restoreNow`): back on the
 * click, confirmed by the reply; a refused Undo drops it, so the client's copy (without the item) shows.
 */
export const CONFIRMED_KEEP_MS = 30_000;

let entries: Readonly<Record<string, PendingRemoval>> = {};
const listeners = new Set<() => void>();
const commit = (next: Record<string, PendingRemoval>) => { entries = next; for (const l of listeners) l(); };
export const removalStoreKey = (workspaceId: string, what: string) => `${workspaceId}/${what}`;

/** Hide it now, before the request: the click's frame draws without it. `seen`: only the occurrence that was removed. */
export function hideNow(workspaceId: string, what: string, seen?: string): void {
  commit({ ...entries, [removalStoreKey(workspaceId, what)]: { at: Date.now(), ...(seen === undefined ? {} : { seen }) } });
}
/** Undo: show it again now, before the request (`restore` draws it if the client's copy no longer has it). */
export function restoreNow(workspaceId: string, what: string, restore: Restore = {}): void {
  commit({ ...entries, [removalStoreKey(workspaceId, what)]: { at: Date.now(), restore } });
}
/** The server has it removed (or, for an Undo, back): keep hiding until its copy shows that (settleRemovals), at most CONFIRMED_KEEP_MS. */
export function confirmRemoval(workspaceId: string, what: string): void {
  const k = removalStoreKey(workspaceId, what); const p = entries[k]; if (!p) return;
  const next = { ...p, confirmed: true };
  commit({ ...entries, [k]: next });
  const t = setTimeout(() => { if (entries[k] === next) dropRemoval(workspaceId, what); }, CONFIRMED_KEEP_MS) as { unref?: () => void }; t.unref?.();
}
/** Refused, or Undo: it shows again as the client's copy has it. */
export function dropRemoval(workspaceId: string, what: string): void {
  const k = removalStoreKey(workspaceId, what); if (!(k in entries)) return;
  const { [k]: _, ...rest } = entries; commit(rest);
}
/** The server's copy no longer shows these: nothing left to hide. */
export function settleRemovals(keys: readonly string[]): void {
  const gone = keys.filter(k => k in entries); if (!gone.length) return;
  commit(Object.fromEntries(Object.entries(entries).filter(([k]) => !gone.includes(k))));
}
export const pendingRemovals = () => entries;
export function subscribePendingRemovals(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener); }; }
