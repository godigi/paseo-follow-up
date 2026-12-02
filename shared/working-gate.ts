import type { NeedItem } from "./attention";
import type { Needs, Reason, ReasonEntry } from "./inbox";
import type { ListWorkspace as Workspace } from "./list";
import { mainWait } from "./send-decision";

/**
 * The run-state gate (`a-working-agent-asks-only-what-it-cant-move`): while a followed workspace's main agent is in a
 * turn, Needs you holds back only what that turn is still moving: its PR flags, a finish that asks no more than they do,
 * and Merge, Add reviewers and Send. Everything else stays, and when in doubt it shows. It never applies to another
 * agent's row, nor to background work left running after a turn ended. A view, never a write: stored flags, briefs and
 * workspace items stay, a sign-off leaves what is held back (server/inbox.ts), and what is still true comes back when
 * the turn ends. Both halves of Needs you pass through here: the agent's inbox flag (`liveFlag`, shared/inbox.ts) and
 * its workspace's items (`needsYou`, shared/attention.ts).
 */

/** Whether a workspace item waits for the main agent's turn to end. A new kind answers here before it compiles. */
export const ITEM_WAITS: Record<NeedItem["kind"], boolean> = {
  // Offers on work the turn may still change: made again once it ends.
  merge: true, reviewers: true, send: true,
  // Everything else shows: asked of the developer, or stuck until someone looks.
  question: false, decision: false, answer: false, person: false, hold: false, check: false, message: false,
  retry: false, capped: false, stuck: false,
};

/** Whether a flag waits for the turn to end. A finish waits only when its card asks no more (`asksNoMore`). */
export const FLAG_WAITS: Record<Reason, boolean> = {
  ci: true, review: true, reviewers: true, pr_closed: true, pr_merged: true, finished: true,
  permission: false, error: false, paused: false,
};

export const isRunning = (status: string) => status === "running" || status === "initializing";
/**
 * An inbox row whose agent is in a turn: it reads running, and not only for the background work it ended a turn on, nor
 * while its own permission prompt is open (Paseo still reads "running" then; the workspace record reads mainBusy
 * "permission", which `mainWorking` leaves out too).
 */
export const turnRunning = (row: { status: string; backgroundWork?: number; midTurn?: boolean; awaitingPermission?: boolean }) => isRunning(row.status) && !row.awaitingPermission && (!row.backgroundWork || !!row.midTurn);

/** The main agent is in a turn of its own (or compacting inside one). */
export function mainWorking(w: Pick<Workspace, "mainBusy" | "runtimeBusy" | "backgroundBusy">): boolean {
  const wait = mainWait(w);
  return wait === "turn" || wait === "compacting";
}

/** The workspace items that stay while its main agent works. */
export const itemsWhileWorking = (items: readonly NeedItem[]): NeedItem[] => items.filter(i => !ITEM_WAITS[i.kind]);

/** `decides`: the card holds decisions to pick. */
type CardFacts = { kind: string; state: string; source?: string; questionIds?: string[]; at?: string; decides?: boolean };
/** The asks that say no more than the PR flags do. Any other kind stays. */
const NO_MORE = ["review", "reviewers", "done"];
/** Whether a card asks nothing, or only a review, reviewers or done: no question and no decision to pick. */
export function asksNoMore(b: CardFacts | null): boolean {
  if (!b || b.state !== "open") return true;
  return !b.questionIds?.length && !b.decides && (b.source === "none" || NO_MORE.includes(b.kind));
}
/** Cards about the run itself: shown while it runs, but they carry no flag (a newer turn drops the stale ones). */
const RUN_CARDS = ["permission", "error", "paused"];

/**
 * The flag and card of a main agent in a turn. A finish newer than the turn's start is that turn ending before Paseo
 * stops reading "running": news, kept with its card, as is any finish while the start is unknown (unknown is not off).
 */
export function flagsWhileWorking<B extends CardFacts>(needs: Needs | null, brief: B | null, turnStartedAt: string | null): { needs: Needs | null; brief: B | null } {
  const ofThisTurn = (r: ReasonEntry) => r.reason === "finished" && (!turnStartedAt || r.at >= turnStartedAt);
  const asked = !!brief && !RUN_CARDS.includes(brief.kind) && !asksNoMore(brief);
  const ended = !!needs?.reasons.some(ofThisTurn);
  const card = brief && (asked || ended || RUN_CARDS.includes(brief.kind)) ? brief : null;
  if (!needs) return { needs, brief: card };
  let reasons = needs.reasons.filter(r => !FLAG_WAITS[r.reason] || r.reason === "finished" && (asked || ofThisTurn(r)));
  // The developer's ask never leaves with the flag that happened to carry it (finish flags off, a quiet finish).
  if (!reasons.length && asked) reasons = needs.reasons;
  if (reasons.length === needs.reasons.length) return { needs, brief: card };
  return { needs: reasons.length ? { reasons, since: reasons.map(r => r.at).sort()[0]! } : null, brief: card };
}
