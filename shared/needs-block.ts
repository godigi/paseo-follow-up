import type { NeedItem } from "./attention";
import type { Question } from "./questions";
import { repairBriefPrs, reviewersBriefPr } from "./brief";

/**
 * What one surface's Needs you block shows (the workspace panel, Home's detail pane): one "Needs you · N" frame whose
 * first items are the asks, then one row per other decision. An open question is canonical and renders exactly once:
 *
 *  - the agent's open brief that points at questions (`questionIds`, set by needs_you) becomes the first of those
 *    questions' cards, carrying the brief's context. The brief's own card is never drawn beside it;
 *  - a brief that points at no open question keeps its own card, unless every question it points at is settled (it
 *    is resolving);
 *  - every other open question gets the same card. The first question card is open, the rest are collapsed headers
 *    that expand in place;
 *  - the rows below drop every question, so nothing asks twice. Status invariant an-open-question-renders-once-per-surface.
 *  - Follow-up's own add-reviewers brief folds into its PR's reviewers row, which already names the suggested reviewer
 *    (needsYou), so one PR asks once and counts 1. Invariant one-reviewers-ask-per-pr.
 *  - Follow-up's own PR-event brief ("Merge conflict to fix on #N") folds into the Send repairs row that holds that
 *    PR's repair: Send is the move that fixes it, the brief only opens the PR. With nothing waiting to send (Auto-send
 *    has it), the brief keeps its row. Invariant one-ask-reads-the-same-everywhere.
 *
 * The answer path is the question's own (follow.answer-question), whichever surface it is answered from, so the
 * panel, Home, the pill, the chat card and the brief all clear together.
 */
export type AskCard =
  | { kind: "brief" }
  | { kind: "question"; questionId: string; /** This card carries the open brief's context. */ brief: boolean; expanded: boolean };

export type NeedsBlock = { cards: AskCard[]; rows: NeedItem[]; count: number; /** The row a folded brief rides on (its Send or reviewers row): it carries the brief's context. */ foldedInto?: string };

/** `items`: needsYou(w) (or the snooze-aware activeNeeds). `brief`: the agent's open brief this surface would show, or null. */
export type BlockBrief = { questionIds: readonly string[]; kind?: string; prKey?: string; moves?: readonly { kind: string; prKey?: string | null }[]; source?: string; factsPr?: string | null; ask?: string };
export function needsYouBlock(items: readonly NeedItem[], brief: BlockBrief | null, questions: readonly Pick<Question, "id" | "answer" | "closed">[] = []): NeedsBlock {
  const open = items.filter((i): i is Extract<NeedItem, { kind: "question" }> => i.kind === "question").map(i => i.questionId);
  const linked = brief ? brief.questionIds.filter((id, i, all) => open.includes(id) && all.indexOf(id) === i) : [];
  // Every question the brief points at is answered or withdrawn: the brief is resolving (briefQuestionsEvent), so the
  // answered question never comes back as the brief's own card while the server catches up.
  const resolving = !!brief?.questionIds.length && brief.questionIds.every(id => questions.some(q => q.id === id && (q.answer || q.closed)));
  const reviewersPr = brief?.kind ? reviewersBriefPr(brief as { kind: string }) : null;
  const repairPrs = brief ? repairBriefPrs(brief) : null;
  const into = (reviewersPr ? items.find(i => i.kind === "reviewers" && i.prKey === reviewersPr) : undefined)
    ?? (repairPrs ? items.find(i => i.kind === "send" && !i.finish && (i.prKeys ?? []).some(repairPrs)) : undefined);
  const folded = !!into;
  const cards: AskCard[] = brief && !linked.length && !resolving && !folded ? [{ kind: "brief" }] : [];
  const order = [...linked, ...open.filter(id => !linked.includes(id))];
  order.forEach((questionId, i) => cards.push({ kind: "question", questionId, brief: questionId === linked[0], expanded: i === 0 }));
  const rows = items.filter(i => i.kind !== "question");
  return { cards, rows, count: cards.length + rows.length, ...(into && !linked.length && !resolving ? { foldedInto: into.key } : {}) };
}

/**
 * The invariant's check: every open question appears once among the cards and never as a row, for any brief this
 * surface could show. Null when it holds.
 */
export function onceViolation(items: readonly NeedItem[], briefs: readonly (BlockBrief | null)[]): string | null {
  const open = items.filter(i => i.kind === "question").map(i => (i as Extract<NeedItem, { kind: "question" }>).questionId);
  for (const brief of briefs) {
    const block = needsYouBlock(items, brief);
    const shown = block.cards.flatMap(c => c.kind === "question" ? [c.questionId] : []);
    const label = brief ? `brief → [${brief.questionIds.join(", ")}]` : "no brief";
    for (const id of open) {
      const n = shown.filter(x => x === id).length + block.rows.filter(r => "questionId" in r && r.kind === "question" && r.questionId === id).length;
      if (n !== 1) return `${id} renders ${n} times (${label})`;
    }
    if (brief && block.cards.some(c => c.kind === "brief") && brief.questionIds.some(id => open.includes(id))) return `the brief's own card shows beside its open question (${label})`;
    if (block.cards.filter(c => c.kind === "question" && c.expanded).length > 1) return `more than one question card is open (${label})`;
  }
  return null;
}

/**
 * one-ask-one-title: a brief that points at one open question folds into its card (needsYouBlock), so it takes that
 * question's title as its ask. The Home row, the sidebar row, the pill, the chat card and the panel then name the one
 * thing the developer acts on the same way. The agent's context stays the card's body.
 * say-it-once: a brief over several open questions keeps the agent's own ask ("Two calls on the invoice export"). The
 * first question's title would name the card and then repeat as its item 1. No open question: unchanged.
 */
export function foldedAsk(ask: string, questionIds: readonly string[], questions: readonly Pick<Question, "id" | "title" | "answer" | "closed">[]): string {
  const open = questionIds.map(id => questions.find(q => q.id === id && !q.answer && !q.closed)).filter(q => !!q);
  return open.length === 1 ? open[0].title : ask;
}
