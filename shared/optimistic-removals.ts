/**
 * Removing is instant (invariant 202, `every-remove-is-instant`). 2026-12-02, the developer: "when removing custom
 * panels, it takes a couple seconds instead of being instant". The moment the developer removes something (a shown
 * card's ⋯ → Remove, the Needs-you x on any item), the client holds it as removed (client/pending-removals.ts) and every
 * surface reads its workspaces through `withPendingRemovals`, beside the answers in flight (shared/optimistic-answers.ts):
 * the card leaves `shownCards`, the item reads dismissed exactly as the server will record it (server/dismiss.ts), so
 * the view, Home, the pill and every count agree at once and nothing moves when the server's copy lands. A refusal
 * drops the entry, so the item is back, with a one-line note saying why. Undo is the same in reverse: the item is back
 * on the click, and a refused Undo hides it again. Home's "Nobody's on it" rows, which have no workspace, use the same
 * entries under `ISSUES` (withPendingIssues).
 */
import { allNeeds, dismissPrint, isDismissedItem, seenOf, type NeedItem } from "./attention";
import { DISMISS_REASON } from "./questions";
import type { Workspace } from "./model";

/**
 * A removal on its way; `confirmed`: the server replied, kept only until its copy shows it. With `restore` it is the
 * removal's Undo instead: the item shows again on the click, and a shown card goes back where it stood (`card`, `index`)
 * even when the client's copy no longer lists it. A restore settles only after the server confirms it, so a copy sent
 * before the Undo never takes it away again.
 */
export type PendingRemoval = { at: number; confirmed?: boolean; restore?: Restore; /** The occurrence the Remove showed (seenOf): it hides that one and no later one. */ seen?: string };
export type ShownCard = NonNullable<Workspace["shownCards"]>[number];
/** What an Undo needs to draw the item again: a card's summary and place, or a "Nobody's on it" row and its place. */
export type Restore = { card?: ShownCard; need?: { key: string }; index?: number };
/** What is removed: a shown card (`card:<id>`) or a Needs-you item, by its key (`question:Q1`, `merge:example/app#12`…). */
export const cardRemoval = (cardId: string) => `card:${cardId}`;
const cardOf = (what: string) => what.startsWith("card:") ? what.slice(5) : null;

type Q = { id: string; answer: unknown; closed: unknown };
type W = { id: string; questions: readonly Q[]; shownCards?: readonly ShownCard[]; dismissed?: Workspace["dismissed"] };
type Pending = Readonly<Record<string, PendingRemoval>>;

/** The entries under this id, by what they remove. Keys are `<workspaceId>/<what>` (client/pending-removals.ts). */
function entriesFor(id: string, pending: Pending): [string, PendingRemoval][] {
  const prefix = `${id}/`;
  const out: [string, PendingRemoval][] = [];
  for (const k in pending) if (k.startsWith(prefix)) out.push([k.slice(prefix.length), pending[k]!]);
  return out;
}
const isDismissedQ = (q: Q) => !!q.closed && !!(q.closed as { dismissed?: boolean }).dismissed;
/** Puts `item` back at `index` (clamped), unless the list already has it. */
function putBack<T extends { id?: string; key?: string }>(list: readonly T[], item: T, index: number | undefined, same: (x: T) => boolean): T[] {
  if (list.some(same)) return list as T[];
  const at = Math.max(0, Math.min(index ?? 0, list.length));
  return [...list.slice(0, at), item, ...list.slice(at)];
}

/**
 * The workspace as the developer's removals make it. Returns the same object when nothing applies, so caches keyed by
 * identity (memoised selectors, perSnapshot) keep working. Pure; never throws.
 */
export function withPendingRemovals<T extends W>(w: T, pending: Pending, now = Date.now()): T {
  const all = entriesFor(w.id, pending);
  if (!all.length) return w;
  let out: T = w;
  const whats = all.filter(([, p]) => !p.restore).map(([what]) => what);
  const restores = all.filter(([, p]) => p.restore);
  // Undo: the card is back where it stood, the question reopens, the item is no longer dismissed (server/dismiss.ts undoDismissItem).
  for (const [what, p] of restores) {
    const card = cardOf(what);
    if (card) { const c = p.restore!.card; if (c) { const next = putBack(out.shownCards ?? [], c, p.restore!.index, x => x.id === card); if (next !== out.shownCards) out = { ...out, shownCards: next }; } continue; }
    const q = /^question:(Q\d+)$/.exec(what)?.[1];
    if (q) { if (out.questions.some(x => x.id === q && isDismissedQ(x))) out = { ...out, questions: out.questions.map(x => x.id === q && isDismissedQ(x) ? { ...x, closed: null } : x) }; continue; }
    if (out.dismissed?.some(d => d.key === what)) out = { ...out, dismissed: out.dismissed.filter(d => d.key !== what) };
  }
  if (!whats.length) return out;
  const cards = new Set(whats.map(cardOf).filter((id): id is string => !!id));
  if (cards.size && out.shownCards?.some(c => cards.has(c.id))) out = { ...out, shownCards: out.shownCards.filter(c => !cards.has(c.id)) };
  const needs = whats.filter(x => !cardOf(x));
  if (!needs.length) return out;
  const at = new Date(now).toISOString();
  // A question's dismissal lives on the question (server/questions.ts dismissQuestion).
  const questions = new Set(needs.map(k => /^question:(Q\d+)$/.exec(k)?.[1]).filter((id): id is string => !!id));
  if (questions.size && out.questions?.some(q => questions.has(q.id) && !q.answer && !q.closed)) {
    out = { ...out, questions: out.questions.map(q => questions.has(q.id) && !q.answer && !q.closed ? { ...q, closed: { at, reason: DISMISS_REASON, by: "developer", dismissed: true } } : q) };
  }
  // Every other item: the dismissal the server records, with the item's print as it stands now.
  const rest = needs.filter(k => !/^question:Q\d+$/.test(k));
  if (rest.length) {
    let items: NeedItem[] = [];
    try { items = allNeeds(out as unknown as Workspace, now); } catch { items = []; }
    const add = items.filter(i => rest.includes(i.key) && shownThen(i, pending[`${w.id}/${i.key}`])).map(i => ({ key: i.key, print: safePrint(i, out), title: i.title.slice(0, 400), at, by: "developer" }));
    if (add.length) out = { ...out, dismissed: [...(out.dismissed ?? []).filter(d => !add.some(a => a.key === d.key)), ...add] };
  }
  return out;
}
function safePrint(i: NeedItem, w: W): string { try { return dismissPrint(i, w as unknown as Workspace); } catch { return ""; } }
/** The item is the occurrence the Remove showed, or the Remove named none (a-stale-remove-or-retry-is-declined). */
const shownThen = (i: NeedItem, p: PendingRemoval | undefined) => p?.seen === undefined || seenOf(i) === p.seen;

/**
 * Entries the server's copy has settled: the card isn't shown there, the question isn't open, the item isn't in Needs
 * you (dismissed, or gone by itself). Read from the server's copy, never the overlaid one.
 */
export function settledRemovals(w: W, pending: Pending, now = Date.now()): string[] {
  const whats = entriesFor(w.id, pending);
  if (!whats.length) return [];
  let live: Set<string> | null = null;
  const open = () => {
    if (live) return live;
    try {
      const all = allNeeds(w as unknown as Workspace, now);
      live = new Set(all.filter(i => !isDismissedItem(w as unknown as Workspace, i) && shownThen(i, pending[`${w.id}/${i.key}`])).map(i => i.key));
    } catch { live = new Set(); }
    return live;
  };
  return whats.filter(([what, p]) => {
    const card = cardOf(what);
    const q = /^question:(Q\d+)$/.exec(what)?.[1];
    // An Undo settles once the server confirmed it and its copy shows the item again.
    if (p.restore) {
      if (!p.confirmed) return false;
      if (card) return !!w.shownCards?.some(c => c.id === card);
      if (q) { const found = w.questions?.find(x => x.id === q); return !found || !isDismissedQ(found); }
      return !w.dismissed?.some(d => d.key === what);
    }
    if (card) return !w.shownCards?.some(c => c.id === card);
    if (q) { const found = w.questions?.find(x => x.id === q); return !found || !!found.answer || !!found.closed; }
    return !open().has(what);
  }).map(([what]) => `${w.id}/${what}`);
}

// ---------- "Nobody's on it": rows with no workspace ----------

/** The store's id for "Nobody's on it" rows (follow.dismiss `issue`): no workspace id looks like it. */
export const ISSUES = "~issues";

/**
 * Home's "Nobody's on it" rows as the developer's removals make them (client/home-view.ts reads the queue through this,
 * so the rows, Needs you's count and the brief line agree): a removed row is gone, an Undo puts it back where it stood.
 * The same object when nothing applies.
 */
export function withPendingIssues<Q extends { needs: readonly { key: string }[] }>(queue: Q, pending: Pending): Q {
  const all = entriesFor(ISSUES, pending);
  if (!all.length) return queue;
  let needs = queue.needs as Q["needs"][number][];
  for (const [key, p] of all) if (p.restore?.need) needs = putBack(needs, p.restore.need as Q["needs"][number], p.restore.index, x => x.key === key);
  const gone = new Set(all.filter(([, p]) => !p.restore).map(([key]) => key));
  if (gone.size && needs.some(n => gone.has(n.key))) needs = needs.filter(n => !gone.has(n.key));
  return needs === queue.needs ? queue : { ...queue, needs };
}
/** The worker's queue settled these: a removed row is gone from it, a confirmed Undo's row is back. */
export function settledIssues(queue: { needs: readonly { key: string }[] }, pending: Pending): string[] {
  return entriesFor(ISSUES, pending).filter(([key, p]) => p.restore ? !!p.confirmed && queue.needs.some(n => n.key === key) : !queue.needs.some(n => n.key === key)).map(([key]) => `${ISSUES}/${key}`);
}
