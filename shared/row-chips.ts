/**
 * One-click chips on a Needs-you row (#397, Q193 = A): one line under the row that answers its headline ask without
 * opening it. Pure, so Home, the sidebar view and the tests agree on what a row offers.
 *
 * - A question (or a decision pointing at one): its lettered options, the recommended one marked. A pick goes through
 *   the card's own Send path (`answerDraft`, `follow.answer-question`; one-answer-flow-for-every-question).
 * - An action: Done. A task's action card answers that card (`isDoneOnly`, one-ask-one-item); a bare Action brief
 *   uses the brief's Done (`follow.brief-action` `move: "done"`).
 * - A finished turn, a merged or closed PR: Sign off.
 * - A review: Open PR (navigation, not an answer).
 * Everything else draws no chip line: the row is today's row. On purpose (Q193 = A, the focused version): a permission
 * (Allow/Deny runs a command, so it should be read in the card first), an unsent draft, a Send/Merge/Add reviewers row
 * (they already have their own one-click on the row), and a question with no options (the answer is words).
 */
import type { HeadlineKey } from "./headline";
import { isDoneOnly, isOpen, TASK_DONE } from "./questions";

export type RowChip =
  | { kind: "pick"; letter: string; label: string; recommended: boolean }
  /**
   * Ends every question row's line: opens the whole question card (the row's peek on desktop Home, the sheet on a phone
   * and in the sidebar view), where every option reads in full with its consequence. `hidden`: options not on the row.
   */
  | { kind: "read"; hidden: number }
  | { kind: "done" }
  | { kind: "signoff" }
  | { kind: "openpr"; label: string; url: string };

export type RowChips = {
  /** What a chip acts on. */
  target:
    | { kind: "question"; workspaceId: string; questionId: string; title: string }
    | { kind: "brief"; agentId: string; briefId: string | null }
    | { kind: "agent"; agentId: string }
    | { kind: "link" };
  chips: RowChip[];
};

type Q = { id: string; title: string; options: readonly { letter: string; label: string }[]; recommend: string | null; need?: string | null; answer?: unknown; closed?: unknown };
type Input = {
  key: HeadlineKey;
  agentId: string | null;
  workspaceId: string | null;
  /** The row's brief, when it is an agent row with one open. */
  brief?: { id?: string; kind: string; state: string; questionIds?: readonly string[] } | null;
  /** The workspace's open questions, in Needs-you order (the one the row's line names first). */
  questions: readonly Q[];
  /** Open PR's link, for a review row. */
  pr?: { label: string; url: string | null } | null;
};

const SIGN_OFF_KEYS: ReadonlySet<HeadlineKey> = new Set(["finished", "pr_merged", "pr_closed"]);

export function rowChips(i: Input): RowChips | null {
  const open = i.questions.filter(q => isOpen(q as never));
  const linked = (i.brief?.questionIds ?? []).map(id => open.find(q => q.id === id)).find(Boolean) ?? null;
  if (i.key === "question" || i.key === "decision" || i.key === "action") {
    const q = linked ?? (i.key === "action" ? open.find(q => isDoneOnly(q)) : open[0]) ?? null;
    if (q && i.workspaceId) {
      const target = { kind: "question" as const, workspaceId: i.workspaceId, questionId: q.id, title: q.title };
      const read: RowChip = { kind: "read", hidden: 0 };
      if (isDoneOnly(q)) return { target, chips: [{ kind: "done" }, read] };
      // No options: the answer is words, so Read alone (the card has its field).
      return { target, chips: [...q.options.map(o => ({ kind: "pick" as const, letter: o.letter, label: o.label, recommended: q.recommend === o.letter })), read] };
    }
    if (i.key === "action" && i.brief && i.agentId && i.brief.state === "open" && i.brief.kind === "action")
      return { target: { kind: "brief", agentId: i.agentId, briefId: i.brief.id ?? null }, chips: [{ kind: "done" }] };
    return null;
  }
  if (SIGN_OFF_KEYS.has(i.key) && i.agentId) return { target: { kind: "agent", agentId: i.agentId }, chips: [{ kind: "signoff" }] };
  if (i.key === "review" && i.pr?.url) return { target: { kind: "link" }, chips: [{ kind: "openpr", label: `Open ${i.pr.label.replace(/\+.*$/, "")}`, url: i.pr.url }] };
  return null;
}

/**
 * What fits on one line of `width` px. Read always ends the line and its width is reserved first (with room for its
 * "+N" when options fold onto it), so no chip is ever pushed past the line's edge. Then the recommended pick, always;
 * then the others in letter order while each keeps at least `floorChars` characters readable (or its whole label).
 * The recommended pick is cut below the floor only when even it alone can't fit; its full words are one step away on
 * Read. `charPx` estimates one character at the chip's type size; `chrome` is a pick's disc, padding and border
 * (`recChrome` with the recommended mark).
 */
export type FitOpts = { charPx: number; chrome: number; recChrome: number; gap: number; maxLabel: number; floorChars: number; readPx: number; readMorePx: number; /** Lines the chips may wrap onto when every option then fits whole (2 on every surface). */ lines?: number };
type Pick = Extract<RowChip, { kind: "pick" }>;
/**
 * A label's width at the average glyph (charPx), plus what wide glyphs ("%", "@", "M", "W", about 0.9 em) add: the
 * average alone suits long labels, but a short one with a "%" ran past it ("4%" drew as "4..").
 */
export const labelPx = (label: string, charPx: number): number => (label.length + 0.6 * (label.match(/[%@MW]/g)?.length ?? 0)) * charPx;
/** Each chip with its max width; brk marks the first chip of a wrapped second line. */
export function fitChips(chips: readonly RowChip[], width: number, o: FitOpts): { chip: RowChip; max: number | null; brk?: boolean }[] {
  const picks = chips.filter((c): c is Pick => c.kind === "pick");
  const hasRead = chips.some(c => c.kind === "read");
  if (!picks.length) return chips.map(chip => ({ chip, max: null }));
  const chromeOf = (p: Pick) => p.recommended ? o.recChrome : o.chrome;
  const natural = (p: Pick) => chromeOf(p) + Math.min(o.maxLabel, labelPx(p.label, o.charPx));
  const floor = (p: Pick) => Math.min(natural(p), chromeOf(p) + o.floorChars * o.charPx);
  const rec = picks.find(p => p.recommended) ?? null;
  const rest = picks.filter(p => p !== rec);
  const readW = (folded: boolean) => hasRead ? o.gap + o.readPx + (folded ? o.readMorePx : 0) : 0;
  // A line may wrap once: when every option fits whole (in letter order, then Read) on that many lines, show them all
  // whole, so a phone or sidebar row with two short options offers both instead of the recommended one alone.
  if ((o.lines ?? 1) > 1) {
    // Whole labels here, past the one-line cap: wrapping is only worth a second line when nothing on it is cut.
    const whole = (p: Pick) => chromeOf(p) + labelPx(p.label, o.charPx);
    if (picks.every(p => whole(p) <= width)) {
    const items = [...picks.map(p => ({ chip: p as RowChip, w: whole(p) })), ...(hasRead ? [{ chip: { kind: "read", hidden: 0 } as RowChip, w: o.readPx }] : [])];
    const brk: boolean[] = []; let lines = 1, x = 0;
    for (const { w } of items) { const b = x > 0 && x + o.gap + w > width; brk.push(b); if (b) { lines++; x = w; } else x += (x ? o.gap : 0) + w; }
    if (lines <= o.lines!) {
      // Read alone on a line looks orphaned: the option before it moves down to keep it company, if its line keeps one.
      const last = brk.length - 1;
      if (hasRead && brk[last] && last >= 2 && !brk[last - 1] && (o.readPx + o.gap + items[last - 1]!.w <= width)) { brk[last] = false; brk[last - 1] = true; }
      return items.map(({ chip, w }, i) => ({ chip, max: chip.kind === "read" ? null : Math.ceil(w), ...(brk[i] ? { brk: true } : {}) }));
    }
    }
  }
  const used = (shown: Pick[]) => shown.reduce((n, p, i) => n + (i ? o.gap : 0) + floor(p), 0);
  const take: Pick[] = rec ? [rec] : [];
  for (const p of rest) {
    const next = [...take, p];
    const folds = next.length < picks.length;
    if (used(next) + readW(folds) > width && take.length) break;
    if (used(next) + readW(folds) > width && !take.length) { take.push(p); break; }
    take.push(p);
  }
  const shown = picks.filter(p => take.includes(p));
  const folded = shown.length < picks.length;
  // Share the room left after the floors: the recommended one grows first, then the others in letter order.
  let spare = width - readW(folded) - used(shown);
  const max = new Map(shown.map(p => [p, floor(p)]));
  if (spare < 0) {
    // Even the floors don't fit (one pick on a narrow line): the first shown pick gives up the difference.
    const first = shown[0]!;
    max.set(first, Math.max(chromeOf(first) + 4 * o.charPx, floor(first) + spare)); spare = 0;
  }
  for (const p of [...(rec && shown.includes(rec) ? [rec] : []), ...shown.filter(p => p !== rec)]) {
    const add = Math.max(0, Math.min(natural(p) - max.get(p)!, spare)); max.set(p, max.get(p)! + add); spare -= add;
  }
  const out: { chip: RowChip; max: number | null }[] = shown.map(p => ({ chip: p, max: Math.ceil(max.get(p)!) }));
  if (hasRead) out.push({ chip: { kind: "read", hidden: picks.length - shown.length }, max: null });
  return out;
}

/** How many lettered chips a layout shows before the rest fold onto Read, until the line's width is known. */
export const CHIP_CAP = { wide: 4, touch: 3, dense: 2 } as const;
/** How wide one option's label may get before it ends in "…" (the full label is in the card, one step away on Read). */
export const CHIP_LABEL_MAX = { wide: 168, touch: 150, dense: 104 } as const;

/** Before the line is measured: every pick up to the cap in letter order, the recommended one always among them, then Read. */
export function visibleChips(chips: readonly RowChip[], cap: number): RowChip[] {
  const picks = chips.filter((c): c is Pick => c.kind === "pick");
  if (picks.length <= cap) return [...chips];
  const rec = picks.findIndex(p => p.recommended);
  const shown = rec >= cap ? [...picks.slice(0, cap - 1), picks[rec]!] : picks.slice(0, cap);
  return [...shown, ...(chips.some(c => c.kind === "read") ? [{ kind: "read" as const, hidden: picks.length - shown.length }] : [])];
}

/** The spoken name of a chip, and the toast's words for what it does. */
export function chipSpoken(c: RowChip, target: RowChips["target"]): string {
  const q = target.kind === "question" ? `${target.questionId}` : "";
  switch (c.kind) {
    case "pick": return `Answer ${q} with ${c.letter}, ${c.label}${c.recommended ? ", recommended" : ""}`;
    case "read": return `Read ${q} in full${target.kind === "question" ? `: ${target.title}` : ""}${c.hidden ? `. ${c.hidden} more option${c.hidden === 1 ? "" : "s"} there` : ""}`;
    case "done": return target.kind === "question" ? `Done: answer ${q} with ${TASK_DONE.label}` : "Done: tell the agent it's done";
    case "signoff": return "Sign off";
    case "openpr": return c.label.replace("Open #", "Open pull request #");
  }
}

/** One line for a row's signature, so a memoised row redraws when its chips change. */
export const chipsSig = (r: RowChips | null | undefined): string => !r ? "" : `${r.target.kind}:${"questionId" in r.target ? r.target.questionId : ""}:${r.chips.map(c => c.kind === "pick" ? `${c.letter}${c.recommended ? "*" : ""}${c.label}` : c.kind === "read" ? `read${c.hidden}` : c.kind).join("|")}`;
