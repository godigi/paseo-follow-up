/**
 * The developer's Later over their own questions and answers (every-open-question-keeps-its-workspace-in-needs-you,
 * a-question-s-later-ends-only-by-time): one record per ask occurrence on the workspace (`Workspace.askLater`), each
 * until a fixed time. A move names exactly the occurrences the clicked row showed and is never widened: an ask that
 * arrived, was asked again or failed again just before the click isn't put off unseen. Nothing but the clock, Bring
 * back now or Undo changes what is covered, so nothing can bring an ended Later back. Pure, so the worker records what
 * the client draws ahead (client/pending-later.ts). Read side: `needsInLater` (shared/attention.ts).
 *
 * Also what a brief still says beside it: a brief whose linked questions are in Later never brings one back
 * (a-brief-never-brings-a-covered-question-back).
 */
import { needsInLater, needsYou, occurrenceOf, type NeedItem } from "./attention";
import type { Brief } from "./brief";
import type { InboxRow } from "./inbox";
import type { ListWorkspace as Workspace } from "./list";
import type { AskLater } from "./model";
import { foldedAsk } from "./needs-block";
import { allQuestions } from "./outside-run";

/**
 * One click's move. `owner`: the row clicked. `keys`: the occurrences it showed. `at`: the click's stamp, which a
 * retried request repeats and Undo names.
 */
export type AskLaterMove =
  | { change: "later"; owner: string; keys: readonly string[]; until: string; at: string }
  | { change: "back"; owner: string; keys: readonly string[] }
  | { change: "undo"; owner: string; at: string };

type W = Pick<Workspace, "askLater">;
const ahead = (until: string | undefined, now: number) => !!until && Date.parse(until) > now;
const stamp = (r: AskLater) => ({ until: r.until, at: r.at, ...(r.owner ? { owner: r.owner } : {}) });

function later(w: Workspace, move: Extract<AskLaterMove, { change: "later" }>, now: number): AskLater[] | null {
  const there = new Set(needsYou(w, now).map(occurrenceOf));
  const records = w.askLater ?? [];
  const next = new Map<string, AskLater>();
  for (const key of move.keys) {
    if (!there.has(key)) continue;
    const prior = records.find(r => r.key === key);
    // A retried request: this click is already recorded, or a newer one has since replaced it.
    if (prior && (prior.at === move.at || prior.was?.at === move.at)) continue;
    next.set(key, { key, by: "developer", until: move.until, at: move.at, owner: move.owner, was: prior && ahead(prior.until, now) ? stamp(prior) : null });
  }
  if (!next.size) return null;
  // Records that can't stand again (their time and the one Undo would restore have both come) go with the write.
  return [...records.filter(r => !next.has(r.key) && (ahead(r.until, now) || ahead(r.was?.until, now))), ...next.values()];
}

/** The workspace's records after the developer's move, or null when nothing changes. */
export function moveAskLater(w: Workspace, move: AskLaterMove, now: number): AskLater[] | null {
  if (move.change === "later") return later(w, move, now);
  const records: NonNullable<W["askLater"]> = w.askLater ?? [];
  if (move.change === "back") {
    const keys = new Set(move.keys);
    const left = records.filter(r => !keys.has(r.key));
    return left.length === records.length ? null : left;
  }
  // Undo: each ask this click moved gets back the Later it replaced, with that one's own end. One moved again since
  // keeps the newer move, and a repeated Undo finds nothing.
  if (!records.some(r => r.at === move.at)) return null;
  return records.flatMap((r): AskLater[] => r.at !== move.at ? [r] : r.was && ahead(r.was.until, now) ? [{ ...r.was, key: r.key, by: "developer", was: null }] : []);
}

/** A time strictly after the copy being changed, whatever the clock says: a cached copy never ties with a developer's move. */
export const strictlyAfter = (previous: string, now: number): string => new Date(Math.max(now, (Date.parse(previous) || 0) + 1)).toISOString();

// ---------- what a brief says beside a Later ----------

/**
 * A brief's linked questions against what is asked now: null when none of them is in Later (the brief reads as it
 * is), else the ones that aren't covered, and whether any of those still asks.
 */
function besideLater(ids: readonly string[], w: Workspace, now: number): { covered: Set<string>; rest: string[]; asks: boolean } | null {
  if (!ids.length || !w.askLater?.length) return null;
  const items = needsYou(w, now);
  const later = needsInLater(w, items, now);
  const idOf = (i: NeedItem) => i.kind === "question" || i.kind === "answer" ? i.questionId : null;
  const active = new Set(items.filter(i => !later.has(i.key)).map(idOf));
  const covered = new Set(items.filter(i => later.has(i.key)).flatMap(i => { const id = idOf(i); return id && !active.has(id) ? [id] : []; }));
  if (!ids.some(id => covered.has(id))) return null;
  const rest = ids.filter(id => !covered.has(id));
  // An id this copy doesn't have is not known to be settled.
  const known = new Map(allQuestions(w).map(q => [q.id, q]));
  return { covered, rest, asks: rest.some(id => { const q = known.get(id); return active.has(id) || !q || !q.answer && !q.closed; }) };
}

/**
 * An agent row as the developer's Later leaves it. A brief that links a covered question asks only for the rest; with
 * nothing else to ask it says nothing, and the finish it came with no longer flags. A permission, a failure, a pause or
 * any other flag stays. A row in Later or without a flag is left as it is.
 */
export function rowBesideLater<R extends Pick<InboxRow, "needs" | "snooze" | "brief">>(row: R, w: Workspace | undefined, now: number): R {
  const b = row.brief;
  if (!w || !row.needs || row.snooze || b?.state !== "open" || !b.questionIds?.length) return row;
  const split = besideLater(b.questionIds, w, now);
  if (!split) return row;
  if (split.asks) return { ...row, brief: { ...b, questionIds: split.rest, ask: foldedAsk(b.ask, split.rest, allQuestions(w)) } };
  const reasons = row.needs.reasons.filter(r => r.reason !== "finished");
  return { ...row, brief: null, needs: reasons.length ? { ...row.needs, reasons } : null };
}

/** The brief a Needs-you surface draws beside the developer's Later: narrowed to what it still asks, or null. */
export function briefBesideLater(b: Brief | null, w: Workspace | undefined, now: number): Brief | null {
  if (!b || !w || b.state !== "open") return b;
  const split = besideLater(b.questionIds, w, now);
  if (!split) return b;
  if (!split.asks) return null;
  return { ...b, questionIds: split.rest, decisions: b.decisions.filter(d => !split.covered.has(d.id)), ask: foldedAsk(b.ask, split.rest, allQuestions(w)) };
}
