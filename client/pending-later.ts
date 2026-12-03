/**
 * The developer's moves on a main agent row's Later that the client's copy may not show yet. The row moves on the click
 * (client/inbox-store.ts), and the questions and answers it shows move with it: every surface reads its workspaces
 * through `withPendingLater` (the live store and useWorkspace), which records the move exactly as the worker will
 * (shared/ask-later.ts), so a question never flashes into a row of its own on the way. A reply confirms it, kept until
 * the client's copy shows it (at most `CONFIRMED_KEEP_MS`); a refusal drops it. Memory only.
 */
import { rowLaterAsks, type RowLaterChange } from "../shared/ask-later";
import { needKey, needsYou } from "../shared/attention";
import type { Workspace } from "../shared/model";

export const CONFIRMED_KEEP_MS = 30_000;

type Move = { change: RowLaterChange; confirmed?: boolean };
let entries: Readonly<Record<string, Move>> = {};
const listeners = new Set<() => void>();
const commit = (next: Record<string, Move>) => { entries = next; for (const l of listeners) l(); };
const keyOf = (workspaceId: string, agentId: string) => `${workspaceId}/${agentId}`;
const drop = (k: string) => { if (!(k in entries)) return; const { [k]: _, ...rest } = entries; commit(rest); };

export const pendingLater = () => entries;
export function subscribePendingLater(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener); }; }

/** Hold the move before its request. Does nothing when the row shows no question or answer it would move. */
export function holdLater(w: Workspace, change: RowLaterChange, now = Date.now()): void {
  let held = change;
  // The needs there at the click: a "next event" Later drawn ahead ends on a newer one, as the worker's record does.
  if (change.change === "later") held = { ...change, seen: needsYou(w, now).map(needKey) };
  if (change.change === "undo") held = { ...change, at: (w.askLater ?? []).filter(r => r.row === change.agentId).map(r => r.at).sort().at(-1) };
  if (!rowLaterAsks(w, held, now)) return;
  commit({ ...entries, [keyOf(w.id, change.agentId)]: { change: held } });
}
export function confirmLater(workspaceId: string, agentId: string): void {
  const k = keyOf(workspaceId, agentId); const p = entries[k]; if (!p) return;
  const next = { ...p, confirmed: true };
  commit({ ...entries, [k]: next });
  const t = setTimeout(() => { if (entries[k] === next) drop(k); }, CONFIRMED_KEEP_MS) as { unref?: () => void }; t.unref?.();
}
export const dropLater = (workspaceId: string, agentId: string) => drop(keyOf(workspaceId, agentId));

/** The workspace as those moves make it; the same object when nothing applies. */
export function withPendingLater<W extends { id: string }>(w: W, pending: Readonly<Record<string, Move>>, now = Date.now()): W {
  let out = w;
  for (const k in pending) {
    if (!k.startsWith(`${w.id}/`)) continue;
    const next = rowLaterAsks(out as unknown as Workspace, pending[k]!.change, now);
    if (next) out = { ...out, ...next };
  }
  return out;
}

/** Whether the worker's copy already reads as the move makes it. */
function shows(w: Workspace, change: RowLaterChange): boolean {
  const records = w.askLater ?? [];
  const over = (k: string) => records.find(r => r.key.startsWith(`${k}|`));
  if (change.change === "later") return (change.keys ?? []).every(k => {
    const record = over(k);
    return record ? record.until === change.until : !needsYou(w).some(i => i.key === k);
  });
  if (change.change === "back" && change.keys) return !change.keys.some(over);
  return !records.some(r => r.row === change.agentId && (change.change !== "undo" || r.at === change.at));
}
/** Drops the confirmed moves this worker's copy shows. Read from the worker's copy, never the overlaid one. */
export function settleLater(w: { id: string }): void {
  for (const [k, p] of Object.entries(entries)) if (p.confirmed && k.startsWith(`${w.id}/`) && shows(w as Workspace, p.change)) drop(k);
}
