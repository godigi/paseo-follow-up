/**
 * The developer's Later over their own questions and answers (every-open-question-keeps-its-workspace-in-needs-you):
 * one record per need on the workspace (`Workspace.askLater`), naming who set it, so a covered question stays in Later
 * while a new one shows, whichever row showed it. Only the developer's moves write it: an agent's snooze never does.
 * Pure, so the worker records what the client draws ahead (client/pending-later.ts). Read side: `needsInLater`
 * (shared/attention.ts).
 */
import { isDeveloperAsk, isDeveloperAskKey, needKey, needsInLater, needsYou, type NeedItem } from "./attention";
import type { AskLater, Workspace } from "./model";

/**
 * What the developer did with an agent row's Later, for the asks that row shows (the main agent's): Later (`again` when
 * the row was already in Later, so only what it covers is re-timed), Bring back now, Undo, or a "next event" row Later
 * that a new flag ended (`woke`). `keys` narrows a Later to those items (the client's optimistic copy).
 */
export type RowLaterChange = { agentId: string; change: "later" | "back" | "undo" | "woke"; until?: string; at?: string; again?: boolean; keys?: readonly string[] };

type W = Workspace;
const stamp = (r: AskLater) => ({ until: r.until, at: r.at, ...(r.seen ? { seen: r.seen } : {}), ...(r.row ? { row: r.row } : {}) });

/** Drops records that can't stand again: a time that has come, or a wake word over a need that is gone. */
function pruned(records: readonly AskLater[], items: readonly NeedItem[], now: number): AskLater[] {
  const live = new Set(items.map(needKey));
  return records.filter(r => Number.isFinite(Date.parse(r.until)) ? Date.parse(r.until) > now : live.has(r.key));
}

function cover(w: W, items: readonly NeedItem[], targets: readonly NeedItem[], until: string, at: string, now: number, row?: string): AskLater[] {
  const seen = items.map(needKey);
  const keys = new Set(targets.map(needKey));
  const before = new Map((w.askLater ?? []).map(r => [r.key, r]));
  return [...pruned(w.askLater ?? [], items, now).filter(r => !keys.has(r.key)), ...targets.map((i): AskLater => {
    const key = needKey(i); const prior = before.get(key);
    return { key, by: "developer", until, at, ...(until === "next-event" ? { seen } : {}), ...(row ? { row } : {}), was: prior ? stamp(prior) : null };
  })];
}

/** The developer's Later on a workspace's own row: the questions and answers among `itemKeys` (all of them without). */
export function laterAsks(w: W, itemKeys: readonly string[] | null, until: string, now: number): AskLater[] {
  const items = needsYou(w, now);
  const targets = items.filter(i => isDeveloperAsk(i) && (!itemKeys || itemKeys.includes(i.key)));
  return targets.length ? cover(w, items, targets, until, new Date(now).toISOString(), now) : w.askLater ?? [];
}

/** Bring back now on a workspace's own row: the records over `itemKeys`, or every record without. */
export function bringBackAsks(w: Pick<W, "askLater">, itemKeys: readonly string[] | null): AskLater[] {
  const records = w.askLater ?? [];
  if (!itemKeys) return [];
  const keys = itemKeys.filter(isDeveloperAskKey);
  return records.filter(r => !keys.some(k => r.key.startsWith(`${k}|`)));
}

/** The workspace's records after the developer's move on `change.agentId`'s row, or null when nothing changes. */
export function rowLaterAsks(w: W, change: RowLaterChange, now: number): AskLater[] | null {
  const records = w.askLater ?? [];
  const mine = (r: AskLater) => r.row === change.agentId;
  switch (change.change) {
    case "later": {
      if (!change.until) return null;
      const items = needsYou(w, now);
      const later = needsInLater(w, items, now);
      // A row in Needs you shows the asks not already in Later; a row already in Later shows the ones it put there.
      const own = new Set(records.filter(mine).map(r => r.key));
      const targets = items.filter(i => isDeveloperAsk(i) && (!change.keys || change.keys.includes(i.key)) && (change.again ? own.has(needKey(i)) : !later.has(i.key)));
      return targets.length ? cover(w, items, targets, change.until, change.at ?? new Date(now).toISOString(), now, change.agentId) : null;
    }
    case "back": return records.some(mine) ? records.filter(r => !mine(r)) : null;
    case "undo": {
      const at = change.at ?? records.filter(mine).map(r => r.at).sort().at(-1);
      const hit = (r: AskLater) => mine(r) && r.at === at;
      if (!records.some(hit)) return null;
      return records.flatMap((r): AskLater[] => !hit(r) ? [r] : r.was ? [{ ...r.was, key: r.key, by: "developer", was: null }] : []);
    }
    case "woke": {
      const ended = (r: AskLater) => mine(r) && r.until === "next-event";
      return records.some(ended) ? records.filter(r => !ended(r)) : null;
    }
  }
}
