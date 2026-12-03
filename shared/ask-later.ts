/**
 * The developer's Later over their own questions and answers (every-open-question-keeps-its-workspace-in-needs-you):
 * one record per need on the workspace (`Workspace.askLater`), naming who set it, so a covered question stays in Later
 * while a new one shows, whichever row showed it. Only the developer's moves write it: an agent's snooze never does,
 * and a move covers only the items the clicked row showed. Pure, so the worker records what the client draws ahead
 * (client/pending-later.ts). Read side: `needsInLater` (shared/attention.ts).
 */
import { isDeveloperAsk, isDeveloperAskKey, needKey, needsYou, newNeed, type NeedItem } from "./attention";
import type { AskLater, Workspace } from "./model";

/**
 * What the developer did with an agent row's Later, for the asks that row shows (the main agent's): Later over `keys`
 * (set or re-timed), Bring back now over `keys`, Undo, or a "next event" row Later that a new flag ended (`woke`).
 * `seen` (the client's copy only): the needs there at the click, so the copy drawn ahead ends where the worker's does.
 */
export type RowLaterChange = { agentId: string; change: "later" | "back" | "undo" | "woke"; until?: string; at?: string; keys?: readonly string[]; seen?: readonly string[] };

type W = Workspace;
/** The two fields a move on the developer's Later over asks writes. */
export type AskLaterPatch = Pick<Workspace, "askLater" | "askLaterSeen">;
export function applyAskLater(w: W, patch: AskLaterPatch): void {
  w.askLater = patch.askLater;
  if (patch.askLaterSeen) w.askLaterSeen = patch.askLaterSeen; else delete w.askLaterSeen;
}

const stamp = (r: AskLater) => ({ until: r.until, at: r.at, ...(r.row ? { row: r.row } : {}) });
const onEvent = (r: AskLater) => r.until === "next-event" || r.was?.until === "next-event";
/** The patch for these records: `seen` is kept only while a "next event" record, or one Undo could put back, reads it. */
const patch = (records: AskLater[], seen: string[] | undefined): AskLaterPatch => ({ askLater: records, askLaterSeen: records.some(onEvent) ? seen : undefined });
const prEnded = (w: Pick<W, "prs">, until: string) => { const state = until.startsWith("pr:") ? w.prs.find(p => p.key === until.slice(3))?.snapshot?.state : null; return state === "MERGED" || state === "CLOSED"; };

/**
 * The records without the coverage that has ended on an event (`known`: the needs there now): a need "next event"
 * wasn't set over, or a PR that is no longer open. What a record replaced ends the same way, so Undo can't revive it.
 * The same array when nothing ended.
 */
function unended(w: Pick<W, "prs" | "askLater" | "askLaterSeen">, known: readonly string[]): AskLater[] {
  const records = w.askLater ?? [];
  if (!records.some(r => onEvent(r) || r.until.startsWith("pr:") || r.was?.until.startsWith("pr:"))) return records;
  const turnedUp = newNeed(known, w.askLaterSeen ?? []);
  const ended = (until: string) => until === "next-event" ? turnedUp : prEnded(w, until);
  if (!records.some(r => ended(r.until) || r.was && ended(r.was.until))) return records;
  return records.flatMap((r): AskLater[] => ended(r.until) ? [] : r.was && ended(r.was.until) ? [{ ...r, was: null }] : [r]);
}

/**
 * a-later-that-ended-stays-ended: drops, in place, the coverage that has ended since it was set, so that what ended it
 * going away again never puts anything back in Later. A new need ends "next event" records and the workspace's own
 * Later (timed too); a merged or closed PR ends a "until it merges" one. Time needs nothing: it only moves forward.
 * The store runs it on every workspace it commits (server/store.ts).
 */
export function endLater(w: W, now: number): void {
  if (!w.snooze && !w.askLater?.length) { if (w.askLaterSeen) delete w.askLaterSeen; return; }
  if (!w.snooze && !w.askLater!.some(r => onEvent(r) || r.until.startsWith("pr:") || r.was?.until.startsWith("pr:"))) return;
  const known = needsYou(w, now).map(needKey);
  const records = unended(w, known);
  if (records !== w.askLater && w.askLater) applyAskLater(w, patch(records, w.askLaterSeen));
  if (!w.snooze) return;
  const over = (z: { until: string; keys: readonly string[] }) => newNeed(known, z.keys) || prEnded(w, z.until);
  if (over(w.snooze)) w.snooze = null;
  else if (w.snooze.was && over(w.snooze.was)) w.snooze = { ...w.snooze, was: null };
}

/** Drops records that can't stand again: a time that has come, or a wake word over a need that is gone. */
function pruned(records: readonly AskLater[], known: ReadonlySet<string>, now: number): AskLater[] {
  return records.filter(r => Number.isFinite(Date.parse(r.until)) ? Date.parse(r.until) > now : known.has(r.key));
}

function cover(w: W, items: readonly NeedItem[], targets: readonly NeedItem[], until: string, at: string, now: number, row?: string, seen?: readonly string[]): AskLaterPatch {
  const known = items.map(needKey);
  const keys = new Set(targets.map(needKey));
  const standing = unended(w, known);
  const before = new Map(standing.map(r => [r.key, r]));
  const records = [...pruned(standing, new Set(known), now).filter(r => !keys.has(r.key)), ...targets.map((i): AskLater => {
    const key = needKey(i); const prior = before.get(key);
    return { key, by: "developer", until, at, ...(row ? { row } : {}), was: prior ? stamp(prior) : null };
  })];
  // One set for every "next event" record: while an earlier one stands, every need here was already in it.
  const kept = standing.some(onEvent) ? w.askLaterSeen : undefined;
  return patch(records, kept ?? [...seen ?? known]);
}

const asksAmong = (items: readonly NeedItem[], keys: readonly string[]) => { const shown = new Set(keys); return items.filter(i => isDeveloperAsk(i) && shown.has(i.key)); };

/** The developer's Later on a workspace's own row: the questions and answers among `itemKeys` (all of them without). Null: none. */
export function laterAsks(w: W, itemKeys: readonly string[] | null, until: string, now: number, at = new Date(now).toISOString()): AskLaterPatch | null {
  const items = needsYou(w, now);
  const targets = itemKeys ? asksAmong(items, itemKeys) : items.filter(isDeveloperAsk);
  return targets.length ? cover(w, items, targets, until, at, now) : null;
}

/** The records without those over these items, whichever row set them. Null when none is. */
function without(w: Pick<W, "askLater" | "askLaterSeen">, itemKeys: readonly string[]): AskLaterPatch | null {
  const records = w.askLater ?? [];
  const keys = itemKeys.filter(isDeveloperAskKey).map(k => `${k}|`);
  const left = records.filter(r => !keys.some(k => r.key.startsWith(k)));
  return left.length === records.length ? null : patch(left, w.askLaterSeen);
}

/** Bring back now on a workspace's own row: the records over `itemKeys`, or every record without. Null when none changes. */
export function bringBackAsks(w: Pick<W, "askLater" | "askLaterSeen">, itemKeys: readonly string[] | null): AskLaterPatch | null {
  if (itemKeys) return without(w, itemKeys);
  return w.askLater?.length ? patch([], undefined) : null;
}

/**
 * Undo of the Later set at `at`: each record it wrote (among `which`) goes back to the one it replaced, with that one's
 * own end, or away when it replaced none (or one that has ended since). Null when that Later no longer stands anywhere.
 */
function undone(w: Pick<W, "askLater" | "askLaterSeen">, at: string | undefined, which: (r: AskLater) => boolean): AskLaterPatch | null {
  const records = w.askLater ?? [];
  const hit = (r: AskLater) => r.at === at && which(r);
  if (!records.some(hit)) return null;
  return patch(records.flatMap((r): AskLater[] => !hit(r) ? [r] : r.was ? [{ ...r.was, key: r.key, by: "developer", was: null }] : []), w.askLaterSeen);
}
/** Undo of a workspace row's Later, over the items that row showed. */
export function undoAsks(w: Pick<W, "askLater" | "askLaterSeen">, at: string, itemKeys: readonly string[] | null): AskLaterPatch | null {
  const keys = itemKeys?.map(k => `${k}|`);
  return undone(w, at, r => !keys || keys.some(k => r.key.startsWith(k)));
}

/** The workspace's records after the developer's move on `change.agentId`'s row, or null when nothing changes. */
export function rowLaterAsks(w: W, change: RowLaterChange, now: number): AskLaterPatch | null {
  const records = w.askLater ?? [];
  const mine = (r: AskLater) => r.row === change.agentId;
  switch (change.change) {
    case "later": {
      if (!change.until || !change.keys) return null;
      const items = needsYou(w, now);
      const targets = asksAmong(items, change.keys);
      return targets.length ? cover(w, items, targets, change.until, change.at ?? new Date(now).toISOString(), now, change.agentId, change.seen) : null;
    }
    // Exactly what the row showed, whichever row put it off; a move that names nothing takes back this row's own.
    case "back": return change.keys ? without(w, change.keys) : records.some(mine) ? patch(records.filter(r => !mine(r)), w.askLaterSeen) : null;
    case "undo": return undone(w, change.at ?? records.filter(mine).map(r => r.at).sort().at(-1), mine);
    case "woke": {
      const ended = (r: { until: string; row?: string }) => r.row === change.agentId && r.until === "next-event";
      if (!records.some(r => ended(r) || r.was && ended(r.was))) return null;
      return patch(records.flatMap((r): AskLater[] => ended(r) ? [] : r.was && ended(r.was) ? [{ ...r, was: null }] : [r]), w.askLaterSeen);
    }
  }
}
