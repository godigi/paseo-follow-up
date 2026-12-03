/**
 * The one call every menu writes the developer's Later over their questions and answers with (follow.control `asks`),
 * naming exactly the occurrences the clicked row showed (shared/ask-later.ts), and the moves the client's copy doesn't
 * show yet. A main agent row moves on the click (client/inbox-store.ts), and the questions it shows move with it: every
 * surface reads its workspaces through `withPendingLater` (the live store and useWorkspace), which records the move
 * exactly as the worker will, so a question never flashes into a row of its own on the way. A reply confirms it, kept
 * until the client's copy is as new as the reply (at most `CONFIRMED_KEEP_MS`); a refusal drops it. Memory only.
 */
import type { RpcInput, RpcOutput } from "@getpaseo/plugin";
import { moveAskLater, type AskLaterMove } from "../shared/ask-later";
import type { controlRpc } from "../shared/contracts";
import type { Workspace } from "../shared/model";

export const CONFIRMED_KEEP_MS = 30_000;

type Held = { workspaceId: string; move: AskLaterMove; /** The reply's updatedAt: a copy as new as it has the move. */ confirmedAt?: string };
let entries: Readonly<Record<string, Held>> = {};
let next = 0;
const listeners = new Set<() => void>();
const commit = (value: Record<string, Held>) => { entries = value; for (const l of listeners) l(); };
const drop = (id: string) => { if (!(id in entries)) return; const { [id]: _, ...rest } = entries; commit(rest); };

export const pendingLater = () => entries;
export function subscribePendingLater(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener); }; }

/** Draw the move before its request. Returns the id its reply confirms or drops. */
export function holdLater(workspaceId: string, move: AskLaterMove): string {
  const id = `${++next}`;
  commit({ ...entries, [id]: { workspaceId, move } });
  return id;
}
export function confirmLater(id: string, updatedAt: string | undefined): void {
  const p = entries[id]; if (!p) return;
  const held = { ...p, confirmedAt: updatedAt ?? "" };
  commit({ ...entries, [id]: held });
  const t = setTimeout(() => { if (entries[id] === held) drop(id); }, CONFIRMED_KEEP_MS) as { unref?: () => void }; t.unref?.();
}
export const dropLater = drop;

/** The workspace as those moves make it; the same object when nothing applies. */
export function withPendingLater<W extends { id: string }>(w: W, pending: Readonly<Record<string, Held>>, now = Date.now()): W {
  let out = w;
  for (const id in pending) {
    if (pending[id]!.workspaceId !== w.id) continue;
    const askLater = moveAskLater(out as unknown as Workspace, pending[id]!.move, now);
    if (askLater) out = { ...out, askLater };
  }
  return out;
}
/** Drops the confirmed moves this copy already has. Read from the worker's copy, never the overlaid one. */
export function settleLater(w: { id: string; updatedAt: string }): void {
  for (const [id, p] of Object.entries(entries)) if (p.workspaceId === w.id && p.confirmedAt && Date.parse(w.updatedAt) >= Date.parse(p.confirmedAt)) drop(id);
}

type Control = (input: RpcInput<typeof controlRpc>) => Promise<unknown>;
/** Sends a move already drawn (`id`, holdLater): the reply confirms it, a refusal lets go. */
export async function sendHeldLater(control: Control, workspaceId: string, move: AskLaterMove, id: string): Promise<void> {
  try { const reply = await control({ workspaceId, asks: { ...move, ...("keys" in move ? { keys: [...move.keys] } : {}) } as never }) as RpcOutput<typeof controlRpc> | undefined; confirmLater(id, reply?.updatedAt); }
  catch (error) { dropLater(id); throw error; }
}
