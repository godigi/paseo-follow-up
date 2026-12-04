import { prTone, stackOrder, type NeedItem, type PrTone } from "./attention";
import type { Pr, Workspace } from "./model";
import { agentRunning, type InboxRow } from "./inbox";
import { rowChips, type RowChips } from "./row-chips";
import { needsYouBlock, type BlockBrief } from "./needs-block";
import { briefKey, drawnHead, HEADLINE_ICON, HEADLINE_TONE, HEADLINE_WORD, rowWord, workspaceHeadline, type HeadlineKey, type HeadlineTone } from "./headline";
import type { BriefKind } from "./brief";
import type { Question } from "./questions";

/**
 * The new workspace view's pure parts (client/view-r.tsx, invariants 220-223): the index's section order, what a
 * folded section header says, how PRs group into rows, and which key does what. The client draws; this decides.
 */

export type IndexSection = "goal" | "needs" | "agents" | "prs" | "links" | "tasks" | "cards";

/**
 * The index's sections in order. Wide (the tab, Home's pane): the goal first, so every screen says what the workspace
 * is for. Narrow (the side panel, a phone): Needs you first and the goal under it, so the first screen is the decision.
 */
export function indexSections(wide: boolean): IndexSection[] {
  return wide ? ["goal", "needs", "agents", "prs", "links", "tasks", "cards"] : ["needs", "goal", "agents", "prs", "links", "tasks", "cards"];
}

/** A section header's count and the most urgent thing in it, in words, for when it is folded. */
export type SectionSummary = { count: number; state: string | null; tone: "danger" | "warning" | "plain" };

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const STATE_RANK: PrTone[] = ["danger", "warning", "pending", "draft", "approved", "unknown", "merged", "closed"];

/**
 * Needs you, one entry per index row (invariant 224, one-needs-you-count): the tool asks as one row, then the asks and
 * rows of the workspace's one Needs you block (shared/needs-block.ts needsYouBlock). A brief that points at an open
 * question folds into that question's row (invariant 79, one ask, one item), so a decision brief and its own question
 * are one row, as in the panel's block. Every Needs-you number in the view (the section header open and folded, the
 * header's "N need you", the overview's "N things need you") is needsCount of this list, so they always agree, and
 * they equal the block's own count.
 * `brief`: the main agent's open brief this surface shows (true: one with no question and no kind), or null.
 */
export type NeedEntry = { kind: "permissions"; count: number } | { kind: "brief"; briefKind: BriefKind | null }
  | { kind: "item"; item: NeedItem; /** This row carries the brief's context: the question it points at, or the Send or reviewers row it folded into. */ withBrief?: boolean };
export type EntriesExtra = { permissions: number; brief: BlockBrief | boolean | null; questions?: readonly Pick<Question, "id" | "answer" | "closed">[] };
export function needsEntries(items: readonly NeedItem[], extra: EntriesExtra): NeedEntry[] {
  const brief: BlockBrief | null = extra.brief === true ? { questionIds: [] } : extra.brief || null;
  const block = needsYouBlock(items, brief, extra.questions ?? []);
  const asks: NeedEntry[] = block.cards.flatMap((c): NeedEntry[] => {
    if (c.kind === "brief") return [{ kind: "brief", briefKind: (brief?.kind as BriefKind | undefined) ?? null }];
    const item = items.find(i => i.kind === "question" && i.questionId === c.questionId);
    return item ? [{ kind: "item", item, ...(c.brief ? { withBrief: true } : {}) }] : [];
  });
  return [...(extra.permissions ? [{ kind: "permissions" as const, count: extra.permissions }] : []), ...asks, ...block.rows.map(item => ({ kind: "item" as const, item, ...(item.key === block.foldedInto ? { withBrief: true } : {}) }))];
}
export const needsCount = (items: readonly NeedItem[], extra: EntriesExtra): number => needsEntries(items, extra).length;

/**
 * What an index Needs-you row is, as Home's rows say it (one icon and word per kind, shared/headline.ts): a question
 * reads Question with its glyph, a Review its PR glyph, a repair Send, a merge Merge. Never a question's glyph or "a
 * question waits" for something that isn't one. `state`: the folded section's words when this entry is first.
 */
export type NeedLook = { key: HeadlineKey; icon: string; tone: HeadlineTone; word: string; state: string };
const STATE: Record<HeadlineKey, string> = {
  permission: "a tool waits for your OK", error: "an agent stopped on an error", paused: "an agent is paused", blocked: "something is blocked on you",
  decision: "a decision waits", question: "a question waits", action: "an action waits for you", repairs: "repairs to send", finish: "not yet confirmed finished",
  merge: "a merge waits", reviewers: "reviewers to add", review: "a review waits", finished: "an agent finished", flagged: "a check failed",
  pr_closed: "a PR closed", pr_merged: "a PR merged",
};
export function needLook(e: NeedEntry): NeedLook {
  const key: HeadlineKey = e.kind === "permissions" ? "permission" : e.kind === "brief" ? (e.briefKind ? briefKey(e.briefKind) : "decision") : workspaceHeadline([e.item])!.key;
  const h = e.kind === "item" ? drawnHead(workspaceHeadline([e.item])!) : null;
  const stopped = e.kind === "item" && e.item.kind === "question" && e.item.state === "stopped";
  return { key, icon: HEADLINE_ICON[key], tone: HEADLINE_TONE[key], word: h ? rowWord(h) : HEADLINE_WORD[key], state: stopped ? "an agent stopped for your answer" : STATE[key] };
}

/**
 * An index row's one-click chips (invariant 200): a question entry offers the chips Home's row offers for that
 * question, Read last (it opens the row in the reader). They sit on needsEntries' rows, so they add no row and no count.
 */
export function needChips(e: NeedEntry, w: Pick<Workspace, "id" | "questions">): RowChips | null {
  if (e.kind !== "item" || e.item.kind !== "question") return null;
  const id = e.item.questionId;
  const q = w.questions.find(x => x.id === id);
  return q ? rowChips({ key: "question", agentId: null, workspaceId: w.id, questions: [q] }) : null;
}

export function sectionSummary(s: IndexSection, w: Pick<Workspace, "prs" | "mainAgentId" | "contributorAgentIds"> & { obligations?: Workspace["obligations"] }, now: number, ctx: {
  rows: readonly Pick<InboxRow, "agentId" | "status" | "subagents">[]; needs: readonly NeedItem[]; cards: readonly { freshness: { kind: string } }[]; links: number; permissions: number; brief: EntriesExtra["brief"]; questions?: EntriesExtra["questions"];
  tasks?: readonly { status: string }[];
}): SectionSummary {
  void now;
  switch (s) {
    case "needs": {
      const entries = needsEntries(ctx.needs, { permissions: ctx.permissions, brief: ctx.brief, questions: ctx.questions });
      if (!entries.length) return { count: 0, state: null, tone: "plain" };
      const stopped = ctx.needs.some(n => n.kind === "question" && n.state === "stopped");
      return { count: entries.length, state: stopped ? "an agent stopped for your answer" : needLook(entries[0]!).state, tone: "warning" };
    }
    case "prs": {
      const open = w.prs.filter(p => p.snapshot?.state === "OPEN");
      const fix = open.filter(p => prTone(p) === "danger").length;
      const look = open.filter(p => prTone(p) === "warning").length;
      const approved = open.filter(p => prTone(p) === "approved").length;
      const state = fix ? `${fix} to fix` : look ? `${plural(look, "needs", "need")} a look` : approved ? `${approved} approved` : open.length ? "in review" : w.prs.length ? "all merged" : null;
      return { count: w.prs.length, state, tone: fix ? "danger" : look ? "warning" : "plain" };
    }
    case "agents": {
      const ids = [w.mainAgentId, ...(w.contributorAgentIds ?? []).filter(id => id !== w.mainAgentId)];
      const rows = ctx.rows.filter(r => ids.includes(r.agentId));
      const working = rows.filter(agentRunning).length;
      const subs = rows.reduce((n, r) => n + (r.subagents ?? 0), 0);
      const state = [working ? `${working} working` : "idle", subs ? plural(subs, "subagent") : null].filter(Boolean).join(" · ");
      return { count: ids.length, state, tone: "plain" };
    }
    case "tasks": {
      const tasks = ctx.tasks ?? w.obligations ?? [];
      const open = tasks.filter(t => t.status !== "done" && t.status !== "waived");
      const blocked = open.filter(t => t.status === "blocked").length;
      return { count: open.length, state: blocked ? `${blocked} waiting on you` : open.length ? null : tasks.length ? "all done" : null, tone: blocked ? "warning" : "plain" };
    }
    case "cards": {
      const live = ctx.cards.filter(c => c.freshness.kind === "live").length;
      return { count: ctx.cards.length, state: live ? `${live} live` : null, tone: "plain" };
    }
    case "links": return { count: ctx.links, state: null, tone: "plain" };
    default: return { count: 0, state: null, tone: "plain" };
  }
}

/**
 * The index's PR rows: one per stack of two or more PRs ("4 PRs · 1 to fix"), one per PR outside a stack. Order: the
 * stacks and lone PRs that need something first (worst state), then the rest as they were tracked.
 */
export type StackRow = { kind: "stack"; stack: string; prs: Pr[]; worst: PrTone; words: string } | { kind: "lone"; pr: Pr };
export function stackRows(prs: readonly Pr[]): StackRow[] {
  const names = [...new Set(prs.map(p => p.stack))];
  const out = names.map((stack, i): [StackRow, number] => {
    const mine = stackOrder(prs.filter(p => p.stack === stack));
    if (mine.length === 1) return [{ kind: "lone", pr: mine[0]! }, i];
    const tones = mine.map(prTone);
    const worst = STATE_RANK.find(t => tones.includes(t)) ?? "unknown";
    const fix = tones.filter(t => t === "danger").length;
    const look = tones.filter(t => t === "warning").length;
    const merged = tones.filter(t => t === "merged").length;
    const words = [plural(mine.length, "PR"), fix ? `${fix} to fix` : look ? `${look} to look at` : merged === mine.length ? "all merged" : merged ? `${merged} merged` : null].filter(Boolean).join(" · ");
    return [{ kind: "stack", stack, prs: mine, worst, words }, i];
  });
  const rank = (r: StackRow) => { const t = r.kind === "lone" ? prTone(r.pr) : r.worst; return t === "danger" ? 0 : t === "warning" ? 1 : 2; };
  return out.sort((a, b) => rank(a[0]) - rank(b[0]) || a[1] - b[1]).map(x => x[0]);
}

/**
 * One key, what it does in the view (web; invariant 223, keys-reach-the-reader). Outside text fields only, with no
 * ⌘/Ctrl/Alt except ⌘↵ (Send). j/k and ↑/↓ walk the index; Enter or → move into the reader (its first option, else its
 * first control); a-e pick an option of the question in the reader; Esc or ← go back to the index.
 */
export type KeyIntent = { kind: "step"; by: 1 | -1 } | { kind: "enter" } | { kind: "option"; letter: string } | { kind: "send" } | { kind: "back" } | null;
export function keyIntent(k: { key: string; meta: boolean; ctrl: boolean; alt: boolean; shift: boolean; typing: boolean; inReader: boolean; narrowOpen: boolean; question: boolean }): KeyIntent {
  if ((k.meta || k.ctrl) && k.key === "Enter" && k.question && k.inReader && !k.typing) return { kind: "send" };
  if (k.meta || k.ctrl || k.alt || k.typing) return null;
  if (k.key === "Escape" || (k.key === "ArrowLeft" && k.inReader)) return k.inReader || k.narrowOpen ? { kind: "back" } : null;
  if (!k.inReader && !k.shift && (k.key === "j" || k.key === "ArrowDown")) return { kind: "step", by: 1 };
  if (!k.inReader && !k.shift && (k.key === "k" || k.key === "ArrowUp")) return { kind: "step", by: -1 };
  if (!k.inReader && (k.key === "Enter" || k.key === "ArrowRight")) return { kind: "enter" };
  if (k.question && !k.shift && /^[a-e]$/.test(k.key)) return { kind: "option", letter: k.key.toUpperCase() };
  return null;
}

/**
 * What is queued or sent for one PR, in a few plain words ("Restack queued", "Conflict fix and checks fix queued"):
 * the stack reader's and All's line under a PR. The instruction the agent gets reads in full only in the PR's reader.
 */
const TASK_WORD: Record<string, string> = { conflict: "conflict fix", review: "review fix", checks: "checks fix", restack: "restack", obligation: "task", inventory: "cleanup", completion: "finish check" };
export function queuedWords(tasks: readonly { kind: string; sent: boolean }[]): string | null {
  const group = (sent: boolean) => [...new Set(tasks.filter(x => x.sent === sent).map(x => TASK_WORD[x.kind] ?? "repair"))];
  const parts = [[group(true), "with the agent"], [group(false), "queued"]] as const;
  const s = parts.filter(([w]) => w.length).map(([w, tail]) => `${w.length > 1 ? `${w.slice(0, -1).join(", ")} and ${w.at(-1)}` : w[0]} ${tail}`).join(" · ");
  return s ? s[0]!.toUpperCase() + s.slice(1) : null;
}

/**
 * What the reader shows for the selected row (invariant 221, agents-as-a-tree): the row's own page (kept as opened when
 * it is the same page), or, for a row that only folds (a "N subagents" row), what was already open, else the fallback.
 * The agent row above the subagents opens the agent's chat; the subagents row never does.
 */
export function readerFor<O extends { kind: string }>(row: O | null, opened: O | null, same: (a: O, b: O) => boolean, fallback: O): O {
  if (row && row.kind !== "subagents") return opened && same(opened, row) ? opened : row;
  return opened ?? fallback;
}

/**
 * What reaching an index row does (invariant 221): a press (click, or Enter on it) or a j/k step. A "N subagents" row
 * only folds when pressed and leaves the highlight where it was, so the highlighted row matches the reader; a step
 * may land on it (to fold it with Enter) without changing the reader. Every other row is selected and read.
 */
export function rowSelect(kind: string, how: "press" | "step"): { fold: boolean; select: boolean; read: boolean } {
  if (kind !== "subagents") return { fold: false, select: true, read: true };
  return how === "press" ? { fold: true, select: false, read: false } : { fold: false, select: true, read: false };
}

/**
 * Where a chat card opens the new view (invariant 195): a question's Needs-you row (its ask, else its answer still to
 * send), a card's row. Null when the index has no row for it (a settled question, an Earlier card): the caller opens
 * the reader at the card alone, or leaves the view as it is.
 */
export type ViewAt = { kind: "question"; id: string } | { kind: "card"; id: string };
export function viewAtRow(at: ViewAt, rowKeys: readonly string[]): string | null {
  const keys = at.kind === "question" ? [`need:question:${at.id}`, `need:answer:${at.id}`] : [`card:${at.id}`];
  return keys.find(k => rowKeys.includes(k)) ?? null;
}
