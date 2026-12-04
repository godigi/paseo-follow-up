import { finishLine } from "./status";
import { plainFinishLine, plainSending } from "./plain-words";
import { CHECKS_NOT_STARTED, PR_CHECKING_WORD, checksState } from "./pr-status";
import { finishedTask } from "./finished";
import type { ArchiveFacts } from "./row-menu";
import { sendingOf, type Sending } from "./sending";
import { activeNeeds, liveLine, needsYou, plainLive, prTone, stackOrder, workspaceSnoozed, type NeedItem, type PrTone } from "./attention";
import { activity, type Activity } from "./activity";
import { followUpObligations, recoveryBatch } from "./follow-up";
import { drawnHead, rowLine, rowWord, flagHeadline, HEADLINE_ICON, HEADLINE_TONE, HEADLINE_WORD, workspaceHeadline, withoutBriefQuestions, type Headline, type HeadlineKey, type HeadlineTone } from "./headline";
import { agentRunning, flagFate, quietFinish, rowTitle, sectionOf, type InboxRow } from "./inbox";
import { settled, summary } from "./model";
import type { ListPr as Pr, ListWorkspace as Workspace } from "./list";
import { isOpen as questionOpen } from "./questions";
import { withSettledBrief } from "./optimistic-answers";
import { taskSchedule } from "./task-trigger";
import { agentFacts, lowerLead, nowOf, positionText, type NowWorkspace } from "./now";
import { freshPriorities, priorityRow, type Priority, type PrioritySourceKind } from "./priorities";
import { DEFAULT_SORT, sortItems, type SortMode } from "./sort";
import { messageSender, notificationText, senderLabel, workItems } from "./message-sender";
import { ANSWER_TIER, type ContextRequest } from "./catch-up";
import { questionLine, questionsByWorkspace } from "./your-questions";
import { chipsSig, rowChips, type RowChips } from "./row-chips";
import { prLink } from "./presentation";

/**
 * Home (design §3): every workstream in one list, grouped by what it needs from the developer. Pure, so the
 * grouping and the order inside Needs you are tested without a host. A workstream is a workspace with its root
 * agent; a workspace with several flagged root agents shows one row per agent.
 */

export const HOME_GROUPS = ["needs", "older", "sending", "running", "waiting", "later", "quiet"] as const;
export type HomeGroupId = typeof HOME_GROUPS[number];
export const GROUP_TITLE: Record<HomeGroupId, string> = {
  needs: "Needs you", older: "Older", sending: "Sending", running: "Working", waiting: "Waiting on others", later: "Later", quiet: "Quiet",
};

/**
 * Inside Needs you: blocking asks first, then decisions only the developer makes, then finished turns to sign off, then
 * answers to the developer's own questions (`ANSWER_TIER`, Your questions: something to read, never a blocker).
 */
export type Tier = 0 | 1 | 2 | 3;
export { ANSWER_TIER };
const TIER: Record<HeadlineKey, Tier> = {
  permission: 0, error: 0, paused: 0, blocked: 0, decision: 0, question: 0,
  action: 1, repairs: 1, finish: 1, merge: 1, reviewers: 1, review: 1, flagged: 1,
  finished: 2, pr_closed: 2, pr_merged: 2,
};
export const tierOf = (key: HeadlineKey): Tier => TIER[key];

/**
 * the-blocking-bar-is-per-row: the rows that wear the amber edge: Needs-you rows of tier 0 (the agent stopped until
 * the developer acts). One rule for every list that draws Home's rows (Home, the sidebar view, phones).
 */
export const blocksOn = (s: Pick<Workstream, "group" | "tier">): boolean => s.group === "needs" && s.tier === 0;

/**
 * the-line-wins-the-width: how much of a desktop row's line holds its place before the chip rail yields: its own width
 * (12 px text measured 5.45 px a character in the 1280 render; 5.6 keeps a hair of slack) up to LINE_KEEPS, about 46
 * characters. An overestimate reserves empty room beside a line and truncates chips that fit ("Mer…"). A short line never takes chips' room
 * it doesn't use; a long one keeps 40 characters, then grows into whatever the rail leaves.
 */
export const LINE_KEEPS = 260;
const CHAR_PX = 5.6;
export const lineBasis = (text: string): number => Math.min(LINE_KEEPS, Math.ceil(text.length * CHAR_PX));
/**
 * The most a line grows to: its whole text (plus a character of slack), so leftover room goes to the chip rail. Not
 * wider: at 6.5 px a character the line kept blank room the rail's second chip needed (r7, 1440).
 */
export const lineWidth = (text: string): number => Math.ceil((text.length + 1) * CHAR_PX);
export type BadgeTone = "warning" | "danger" | "success" | "merged" | "muted";
export type Badge = { text: string; tone: BadgeTone };
/**
 * The newest change of main agent within a day, when an agent or Follow-up made it (the developer knows their own).
 * Home badges it; the panel shows "Main agent changed: A → B" with Undo.
 */
export function recentMainChange(w: Pick<Workspace, "mainHistory" | "mainAgentId">, now: number): NonNullable<Workspace["mainHistory"]>[number] | null {
  const last = w.mainHistory?.at(-1);
  return last && last.by !== "developer" && last.to === w.mainAgentId && now - Date.parse(last.at) < 24 * 60 * 60_000 ? last : null;
}
/** `checks.spoken`: what a screen reader says for `text` when the glyph alone would be ambiguous ("4 PRs with failed checks"). */
export type PrChip = { label: string; tone: PrTone; checks: { text: string; tone: BadgeTone; spoken?: string } | null; url: string | null };
/** A Paseo workspace as Home needs it. Untracked workspaces still get a row, in Quiet. */
export type PaseoWorkspaceLite = {
  id: string; name: string; project: string | null; activityAt: string | null;
  /** From the descriptor's git runtime (0.15.x); refreshed by Paseo, never by spawning git here. */
  branch?: string | null;
  /** The descriptor's own PR, when Paseo's GitHub runtime knows one. */
  pr?: { number: number | null; title: string } | null;
  /** What archiving would touch, from the same descriptor (row menu's Archive confirm). */
  archive?: ArchiveFacts;
  /** Paseo's pin (0.17+, shared with Paseo's sidebar): an ISO time, null when unpinned, absent when the host has no pins. */
  pinnedAt?: string | null;
  /** Paseo's workspace labels. */
  labels?: string[];
  /** A workspace an agent or plugin started in the background; hidden unless Show background is on. */
  background?: boolean;
};

export type Workstream = {
  /** Stable list key: `agent:<id>` for an agent row, `ws:<id>` for a workspace row. */
  key: string;
  agentId: string | null;
  workspaceId: string | null;
  title: string;
  /** "› Agent" when the workspace has more than one root agent. */
  agent: string | null;
  project: string | null;
  group: HomeGroupId;
  tier: Tier | null;
  icon: string;
  tone: HeadlineTone | "running" | "success";
  /** Muted second part: the ask, the last action, or why it waits. */
  line: string;
  /** The decisive word for the line ("Permission", "Merge"), when there is one. */
  word: string | null;
  /**
   * What the row draws instead of `word` and `line` (drawnRow): a chore row in plain words. Lookups, routing and the
   * Overseer's hashes read `word` and `line` (plain-words-are-drawn-never-stored).
   */
  plain?: { word: string | null; line: string };
  /**
   * What the row's agent is working on (shared/now.ts), drawn before the line in the title's colour, with its place
   * when the agent listed its steps ("2 of 4"). Absent when nothing is known: the line alone, never a placeholder.
   */
  lead?: { text: string; position: string | null } | null;
  badges: Badge[];
  pr: PrChip | null;
  /** The age shown on the right. */
  at: string | null;
  /** Later rows: when it comes back (an ISO time, "next-event" or "pr:<repo#n>"); the time column shows this instead of the age. */
  wakeAt?: string | null;
  readyToArchive: boolean;
  /**
   * A workspace whose only ask is the backlog Auto-send found when it turned on: how many repairs wait for its Send.
   * Needs you draws every such row behind one line ("12 repairs waiting for your OK") that counts once (needsLines).
   */
  backlog?: number;
  /** Latest activity anywhere on the workstream, for the Recent sort. */
  activityAt?: string | null;
  /** Existing importance data: a big open question. */
  urgent?: boolean;
  /** The nearest task deadline, when a scheduled task has one. */
  due?: string | null;
  /** A fresh external priority (Priority sort): the one-line reason and its sources. Never invented. */
  priority?: { score: number; reason: string; source: { kind: PrioritySourceKind; label: string } | null } | null;
  /**
   * The workspace's first live Compass note as one line ("Dana: APP-142 before the demo"), on the row that owns its
   * lines. A live note is a reason: a row the ranker gave no reason shows it (docs/compass.md).
   */
  compass?: string | null;
  /**
   * How many of the workspace's agents are running (an agent row without a workspace: its own agent), whichever group
   * the row is in (`runningIn`, invariant 240). Needs-you rows show it after their line ("2 running"); every other group
   * says it by being there.
   */
  running?: number;
  /** Sending rows: the Send now the server would take (never one that waits on the developer: that's in Needs you). */
  sendNow?: { batchId: string; count: number; what: string } | null;
  /** Needs-you rows: the one line of one-click chips that answers the headline ask (shared/row-chips.ts, #397). */
  chips?: RowChips | null;
  /** Changes whenever anything shown on the row changes, so a memoised row re-renders only then. */
  sig: string;
};


export type HomeGroup = { id: HomeGroupId; title: string; items: Workstream[] };
export type HomeModel = {
  groups: HomeGroup[]; needs: number; byKey: Map<string, Workstream>;
  /** Decision Q8's raised Linear issues (no workspace, so no row of their own): they head Needs you and count in it. */
  raised?: number;
  /** One hold line per machine, shown once at the top of Sending, and only while Sending has rows. */
  hold: string | null;
  /** The sort the groups are in, and when fresh external priorities were ranked (null: "By urgency"). */
  sort: SortMode; rankedAt: string | null;
  /** The fresh external priorities the Priority sort read, so `resortHome` orders the same rows the same way. */
  priorities?: Map<string, Priority>;
  /** How many workspaces have a running agent, in any group (invariant 240): what a summary's "N running" counts. */
  running?: number;
};

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
/** In flight: the send glyph. Queued to go out on its own: the clock family, never Running's spinner (Q51). */
const sendingIcon = (s: Sending) => s.state === "sent" ? "Send" : "ClockArrowUp";

type ChipChecks = NonNullable<PrChip["checks"]>;
/** One PR's checks as the chip says them. Null: its status isn't known (unknown is not ✓). */
function prChecks(s: Pr["snapshot"]): ChipChecks | null {
  return !s?.complete ? null
    : s.state === "MERGED" ? { text: "merged", tone: "merged" }
    : s.state === "CLOSED" ? { text: "closed", tone: "muted" }
    : s.failedChecks?.length ? { text: `✗ ${s.failedChecks.length}`, tone: "danger", spoken: plural(s.failedChecks.length, "failed check") }
    : checksState(s) === "running" ? { text: PR_CHECKING_WORD, tone: "muted" }
    : checksState(s) === "not-started" ? { text: CHECKS_NOT_STARTED.toLowerCase(), tone: "muted" }
    : s.draft ? { text: "draft", tone: "muted" }
    : s.threads?.length ? { text: plural(s.threads.length, "thread"), tone: "warning" }
    : { text: "✓", tone: "success", spoken: "checks passed" };
}
/**
 * The PR chip as a screen reader says it, the same on every surface that draws it (a Home row's label, the detail
 * pane's chip, the phone's meta line): "Pull request #1029 and 125 more, 4 PRs with failed checks". The glyph alone
 * is ambiguous: "✗ 4" counts PRs on a chip for many open PRs and checks on a chip for one.
 */
export function prChipSpoken(pr: PrChip): string {
  const [, number, more] = /^(#\d+)(?:\+(\d+))?$/.exec(pr.label) ?? [, pr.label, undefined];
  const name = `Pull request ${number}${more ? ` and ${more} more` : ""}`;
  return pr.checks ? `${name}, ${pr.checks.spoken ?? pr.checks.text}` : name;
}
/** How bad an open PR's checks are, worst first: failing, open threads, unknown, running, draft, clear. */
function chipRank(s: Pr["snapshot"]): number {
  // A failed check read before a partial read is still a failure: the chip counts it as the live line does.
  if (s?.failedChecks?.length) return 0;
  if (!s?.complete) return 2;
  return s.threads?.length ? 1 : s.checksPending ? 3 : s.draft ? 4 : 5;
}
/** A PR summary as a row draws it: "#2143 +5", the count apart from the number (the label keeps "#2143+5"). */
export const prLabelText = (label: string): string => label.replace(/\+(\d)/, " +$1");

/**
 * The PR chip (`a-pr-summary-says-the-worst`): the workspace's PRs in one chip, so it says the worst of its open PRs,
 * never the first one's. It names the first open PR in stack order with the worst state ("#1058+125"), else the first
 * that hasn't settled, else the last; "+n" counts the rest. At failing checks it counts the PRs failing ("✗ 4", spoken
 * "4 PRs with failed checks"), the same number as the panel's "Checks failed on 4 PRs"; at open threads it adds up the
 * threads. An open PR whose status isn't known keeps it from saying ✓. 2026-11-22: a
 * 126-PR workspace with four PRs failing checks read "#1001+125 ✓", the first PR's state.
 */
export function prChip(w: Workspace | undefined): PrChip | null {
  if (!w?.prs.length) return null;
  const ordered = stackOrder(w.prs);
  const open = ordered.filter(p => !settled(p));
  const more = (open.length || ordered.length) - 1;
  if (open.length <= 1) {
    const pr: Pr = open[0] ?? ordered.at(-1)!;
    return { label: `#${pr.number}${more > 0 ? `+${more}` : ""}`, tone: prTone(pr), checks: prChecks(pr.snapshot), url: pr.snapshot?.url ?? null };
  }
  const ranks = open.map(p => chipRank(p.snapshot));
  const worst = Math.min(...ranks);
  const at = open.filter((_, i) => ranks[i] === worst);
  const pr = worst < 5 ? at[0]! : open[0]!;
  const sum = (f: (s: NonNullable<Pr["snapshot"]>) => number) => at.reduce((n, p) => n + f(p.snapshot!), 0);
  const checks: ChipChecks | null = worst === 0 ? { text: `✗ ${at.length}`, tone: "danger", spoken: `${plural(at.length, "PR")} with failed checks` }
    : worst === 1 ? { text: plural(sum(s => s.threads?.length ?? 0), "thread"), tone: "warning" }
    : worst === 2 ? null
    : prChecks(pr.snapshot);
  return { label: `#${pr.number}${more > 0 ? `+${more}` : ""}`, tone: prTone(pr), checks, url: pr.snapshot?.url ?? null };
}

/**
 * the-rail-keeps-its-first-chip: what the line's reserve (`lineBasis`) leaves for the rail's first chip, the most telling
 * one (`railChips`): its width at 11 px (about 5.1 px a character, with padding, icon and border, plus 8 px of
 * slack), whole. The rail also starts at this width (`ChipRail`'s flexBasis).
 * 2026-11-29: once a question row's line was the whole question, the line held 260 px at 1280 and Billing retries' chip
 * shrank to "#142+1", cutting its red "✗ 1".
 */
const CHIP_CHAR_PX = 5.1;
export function railKeeps(s: Pick<Workstream, "badges" | "pr">): number {
  const first = railChips(s)[0];
  if (!first) return 0;
  const px = first.kind === "badge" ? 12 + first.badge.text.length * CHIP_CHAR_PX
    : 2 + 12 + 11 + 4 + first.pr.label.length * CHIP_CHAR_PX + (first.pr.checks ? 4 + first.pr.checks.text.length * CHIP_CHAR_PX : 0);
  // +8: the rail starts at this width, and a few pixels short clipped the chip's last mark ("#142+1 ✗…", r7 1280). Whole:
  // the first chip takes its width from the line (down to LINE_FLOOR), or drops into "+N", never cut.
  return Math.ceil(px) + 8;
}

/**
 * a-row-never-clips-a-chip (invariants 34 and 176): the line keeps its reserve (`lineBasis`, up to `LINE_KEEPS`) first;
 * the rail's first chip takes width from the line down to `LINE_FLOOR` (the line shrinks before the rail does); every
 * chip that doesn't fit whole, the first included below that floor, drops into "+N". The ask text is what people read,
 * so the line is never a stub.
 */
export const LINE_FLOOR = 160;
export const lineFloor = (text: string): number => Math.min(LINE_FLOOR, Math.ceil(text.length * CHAR_PX));
/**
 * Below this a squeezed line shows nothing, not a lone separator or "· …": its words wrap onto a hidden second line.
 * About "· " and three characters with the ellipsis at 12 px.
 */
export const LINE_SHOWS = 40;
/** A wide row's title keeps this much (or its own width) when the list is too narrow for everything else. */
export const TITLE_KEEPS = 80;
export const titleFloor = (title: string): number => Math.min(TITLE_KEEPS, Math.ceil(title.length * 7));
/**
 * nothing-runs-onto-the-time (invariant 34): what a wide row's line must leave for the rest of its line when the list is
 * narrow, generously estimated (7 px a character at 12-13 px): the title's floor, the word, the running mark, the rail
 * at "+N", Send now, the gaps. The line's floor is LINE_FLOOR only while the row has that much beside it; below, it
 * gives way before the title's floor does, so in a 400 px list the line shortens instead of drawing over the time.
 */
export function rowReserve(r: { title: string; word: string | null; mark: string | null; rail: boolean; sendNow: boolean }): number {
  return 10 + titleFloor(r.title) + (r.word ? r.word.length * 7 : 0) + (r.mark ? r.mark.length * 7 + 31 : 0) + (r.rail ? 40 : 0) + (r.sendNow ? 100 : 0) + 10;
}
/**
 * A wide row's running mark ("· ◌ 2 running") keeps its whole width while the row has `reserve` (the title's floor,
 * the word, "+N", the gaps) beside it, and only below that gives way, down to its spinner. Flex shrink factors can't
 * order this: the overflow is shared by factor times width, so a mark beside a long title still lost a pixel and read
 * "2 runni…" at 1440 (2026-12-04).
 */
/**
 * A wide row's title never flex-shrinks; its max-width is the room the rest of the row leaves (`others`: the word, the
 * line's floor, the running mark, "+N", the gaps), capped at 55 % and never under `titleFloor`. A shrink factor lost it
 * a pixel to its line ("acme-split-shipme…" at 1440), and a min-width from an estimate padded short titles with blank
 * room (2026-12-04); a max-width does neither: a title that fits is drawn at its own width.
 */
export const titleMaxCss = (title: string, others: number): string => `max(${titleFloor(title)}px, min(55%, 100% - ${others}px))`;
export const markFloorCss = (text: string, size: number, reserve: number): string => {
  const whole = 8 + 4 + size + 4 + Math.ceil(size * 0.62) * text.length + 4, spinner = 8 + 4 + size;
  return `min(${whole}px, max(${spinner}px, 100% - ${reserve}px))`;
};
/** The line's min-width as CSS: LINE_FLOOR (or its own width) while the row has `reserve` beside it, less below. */
export const lineFloorCss = (text: string, reserve: number): string => `min(${lineFloor(text)}px, max(0px, 100% - ${reserve}px))`;
/**
 * Which chips the rail can't show whole, from their laid-out boxes in a rail `width` wide that wraps onto hidden lines:
 * a chip on a later line, or one sticking out of the first (a lone chip wider than the rail). They are not drawn, and
 * the rail says "+N" for them; a chip is never clipped to a sliver. Unmeasured chips count as shown.
 */
export function hiddenChips(boxes: readonly ({ x: number; y: number; width: number } | null)[], width: number | null): Set<number> {
  const out = new Set<number>();
  if (width === null) return out;
  boxes.forEach((b, i) => { if (b && (b.y > 0.5 || b.x < -0.5 || b.x + b.width > width + 0.5)) out.add(i); });
  return out;
}

/** One trailing chip on a desktop row: a semantic badge or the PR chip. */
export type RailChip = { kind: "badge"; badge: Badge } | { kind: "pr"; pr: PrChip };
const TONE_RANK: Record<BadgeTone, number> = { danger: 0, warning: 1, success: 2, merged: 2, muted: 3 };
/**
 * row-chips-never-cover-the-time: a row's chips in the order they keep their place when the row is narrow (the last
 * drops first). Red before amber before green before grey, so a failing check or a conflict outlasts "Approved"; the PR
 * chip ranks by its checks (unknown or muted: just ahead of green) and goes before a badge of the same tone.
 */
export function railChips(s: Pick<Workstream, "badges" | "pr">): RailChip[] {
  const chips: RailChip[] = [...s.badges.map(badge => ({ kind: "badge" as const, badge })), ...(s.pr ? [{ kind: "pr" as const, pr: s.pr }] : [])];
  // The PR chip is the row's link and identity: on a tie it keeps its place ahead of a badge of the same tone, and a
  // muted badge never outlasts it (2026-11-29 critique: "Merge ready" stayed while "#151 ✓" dropped).
  const rank = (c: RailChip) => c.kind === "badge" ? TONE_RANK[c.badge.tone] : c.pr.checks && c.pr.checks.tone !== "muted" ? TONE_RANK[c.pr.checks.tone] - 0.5 : 1.5;
  return chips.map((c, i) => ({ c, i })).sort((a, b) => rank(a.c) - rank(b.c) || a.i - b.i).map(x => x.c);
}

/**
 * a-row-chip-says-what-the-word-does-not (P2-2): the badges a row's word already says. A Question row needs no "Asks
 * you", a Merge row no "Merge ready", and a row whose PR merged or closed no "Approved" (that reads as a contradiction:
 * the word speaks for the PRs). A badge only adds a fact, so the reason line keeps the width.
 */
const SAID_BY_WORD: Partial<Record<HeadlineKey, readonly string[]>> = {
  merge: ["Merge ready", "Approved"], reviewers: ["No reviewers"], pr_merged: ["Approved"], pr_closed: ["Approved"],
};
export const wordSays = (key: HeadlineKey | null | undefined, badge: string): boolean => !!key && !!SAID_BY_WORD[key]?.includes(badge);

/**
 * one-age-per-ask: a row headlined by a question is as old as the question (its `askedAt`), on Home, the sidebar and
 * Catch up's meta line, the same age the question card shows ("Asked 39m ago"). Never the flag's or the workspace's
 * time, which read 34m and 39m beside "Asked 40m ago" for one Q1 (2026-11-29 polish audit P2-3).
 */
export function askedAt(h: Pick<Headline, "key">, items: readonly NeedItem[], w: Pick<Workspace, "questions"> | undefined): string | null {
  if (h.key !== "question" || !w) return null;
  const top = items.find((i): i is Extract<NeedItem, { kind: "question" }> => i.kind === "question");
  return top ? w.questions.find(q => q.id === top.questionId)?.askedAt ?? null : null;
}

/**
 * Up to two semantic badges, most telling first: facts the row's word doesn't say (`wordSays`). The headline's own
 * kind (Permission, Question, Error, Paused) is the word, never a badge too.
 */
export function badges(input: { headline: Headline | null; row?: InboxRow; workspace?: Workspace; items: NeedItem[] }): Badge[] {
  const out: Badge[] = [];
  const { headline: h, row, workspace: w, items } = input;
  const add = (b: Badge) => { if (!wordSays(h?.key, b.text) && !out.some(x => x.text === b.text)) out.push(b); };
  if (items.some(i => i.kind === "retry" && i.exhausted)) add({ text: "Budget reached", tone: "danger" });
  if (items.some(i => i.kind === "merge")) add({ text: "Merge ready", tone: "success" });
  if (items.some(i => i.kind === "reviewers")) add({ text: "No reviewers", tone: "warning" });
  if (w?.prs.some(p => p.snapshot?.state === "OPEN" && p.snapshot.conflict)) add({ text: "Conflict", tone: "danger" });
  if (!items.some(i => i.kind === "merge") && w?.prs.some(p => p.snapshot?.state === "OPEN" && p.snapshot.reviewDecision === "APPROVED")) add({ text: "Approved", tone: "success" });
  if (row && row.muteTurn) add({ text: "Muted turn", tone: "muted" });
  return out.slice(0, 2);
}

function sigOf(s: Omit<Workstream, "sig">): string {
  return [s.group, s.tier, s.icon, s.tone, s.title, s.agent, s.lead ? `${s.lead.text}:${s.lead.position}` : "", s.line, s.word, s.at, s.wakeAt ?? "", s.readyToArchive, s.badges.map(b => b.text).join("|"), s.pr ? `${s.pr.label}:${s.pr.checks?.text}` : "",
    s.priority ? `${s.priority.reason}:${s.priority.source?.label}` : "", s.compass ?? "", s.sendNow ? `send:${s.sendNow.batchId}` : "", chipsSig(s.chips), s.running ?? 0, s.plain ? `${s.plain.word}:${s.plain.line}` : ""].join("\u0001");
}
const sendNowOf = (s: Sending) => s.state === "queued" && s.canSendNow ? { batchId: s.batchId, count: s.count, what: s.what } : null;
/** Where a review row's Open #N goes: the row's PR through prLink (Graphite or GitHub), like every row that names a PR. */
function chipPrUrl(w: Workspace | undefined, pr: PrChip): string | null {
  const n = Number(/^#(\d+)/.exec(pr.label)?.[1]);
  const found = w?.prs.find(p => p.number === n);
  return found ? prLink(found).url : pr.url;
}
/** The row's chips: its headline's ask, the questions in Needs-you order (the one the line names first). */
function chipsOf(key: HeadlineKey, agentId: string | null, w: Workspace | undefined, items: readonly NeedItem[], brief: InboxRow["brief"] | null | undefined, pr: PrChip | null): RowChips | null {
  const order = items.filter((i): i is Extract<NeedItem, { kind: "question" }> => i.kind === "question").map(i => i.questionId);
  const qs = (w?.questions ?? []).filter(q => questionOpen(q));
  const questions = [...order.map(id => qs.find(q => q.id === id)).filter(<T,>(q: T | undefined): q is T => !!q), ...qs.filter(q => !order.includes(q.id))];
  return rowChips({ key, agentId, workspaceId: w?.id ?? null, brief: brief ?? null, questions: questions as never, pr: pr ? { label: pr.label, url: chipPrUrl(w, pr) } : null });
}
const make = (s: Omit<Workstream, "sig">): Workstream => ({ ...s, sig: sigOf(s) });
const stripSig = ({ sig: _sig, ...s }: Workstream): Omit<Workstream, "sig"> => s;
/** The row as drawn: its plain word and line where it has them. */
export const drawnRow = <S extends Pick<Workstream, "plain">>(s: S): S => s.plain ? { ...s, ...s.plain } : s;
/** `plain` for a row whose drawn word or line differs from its data; nothing otherwise, so other rows are untouched. */
const asDrawn = (data: { word: string | null; line: string }, word: string | null, line: string): { plain?: Workstream["plain"] } =>
  word === data.word && line === data.line ? {} : { plain: { word, line } };
/** A headline row's word and line, as data and as drawn; the line drops what the row's PR chip already names. */
function headWords(h: Headline, chip: string | null | undefined): { word: string; line: string; plain?: Workstream["plain"] } {
  const of = (x: Headline) => { const word = rowWord(x), line = rowLine(x, { chip }); return { word, line: line === word ? "" : line }; };
  const data = of(h), shown = of(drawnHead(h));
  return { ...data, ...asDrawn(data, shown.word, shown.line) };
}
/** The same for a workspace's own row, whose line stays even when it repeats the word. */
function wsWords(h: Headline, chip: string | null | undefined): { word: string; line: string; plain?: Workstream["plain"] } {
  const data = { word: rowWord(h), line: rowLine(h, { chip }) }, shown = drawnHead(h);
  return { ...data, ...asDrawn(data, rowWord(shown), rowLine(shown, { chip })) };
}
const lowerFirst = lowerLead;
/**
 * A row's agent line (shared/now.ts nowOf, the panel's and workspace_now's): the work as `lead`, the state as `line`.
 * `fallback` is the line when the state says nothing (unknown). `stated` keeps only what the agent said itself, for
 * rows whose own line already says what they wait on.
 */
function agentLine(w: Workspace | undefined, agentId: string, row: InboxRow | undefined, now: number, fallback: string, stated = false): { lead: Workstream["lead"]; line: string } {
  const ws: NowWorkspace = w ?? { mainAgentId: agentId, batches: [], obligations: [], prs: [] };
  const role = ws.mainAgentId === agentId ? "main" : "contributor";
  const n = nowOf(ws, agentFacts(ws, agentId, role, row), now);
  const work = n.work && (!stated || n.work.source === "stated") ? n.work : null;
  const state = stated || !n.state.text ? fallback : n.state.text;
  return { lead: work ? { text: work.text, position: positionText(work) } : null, line: work && state ? lowerFirst(state) : state };
}

/**
 * running-and-needs-you-are-separate (invariant 240): whether agents run and what a workspace needs from the developer
 * are two facts. Groups place a row by what it needs; this counts, per workspace, the root agents that are running (the
 * inbox's statuses), at least one while the workspace reads busy (`runtimeBusy`). Keyed by workspace id, or
 * `agent:<id>` for an agent with no workspace. Every row reads its count from here.
 */
export function runningIn(rows: readonly Pick<InboxRow, "agentId" | "workspaceId" | "status">[], tracked: Iterable<Pick<Workspace, "id" | "runtimeBusy">>): Map<string, number> {
  const out = new Map<string, number>();
  for (const r of rows) {
    if (!agentRunning(r)) continue;
    const key = r.workspaceId ?? `agent:${r.agentId}`;
    out.set(key, (out.get(key) ?? 0) + 1);
  }
  for (const w of tracked) if (w.runtimeBusy && !out.get(w.id)) out.set(w.id, 1);
  return out;
}
/** What a Needs-you row says after its line while its agents run ("2 running"); null on every other row. */
export const runningMark = (s: Pick<Workstream, "group" | "running">): string | null => s.group === "needs" && s.running ? `${s.running} running` : null;
/** A row's running count: its workspace's, or its own agent's when it has no workspace. */
const runningOf = (running: ReadonlyMap<string, number>, s: Pick<Workstream, "workspaceId" | "key">) => running.get(s.workspaceId ?? s.key) ?? 0;

/** The Home group of a tracked workspace without an agent row: the order buildHome uses below. */
export function trackedGroup(w: Workspace, now: number): HomeGroupId {
  const items = needsYou(w, now);
  if (items.length) return workspaceSnoozed(w, items, now) ? "later" : "needs";
  if (sendingOf(w, now)) return "sending";
  if (w.runtimeBusy) return "running";
  const state = summary(w, now);
  if (state.status === "done") return "quiet";
  // In-flight work the agent tracks (a working or waiting task, an open PR) reads Waiting, never Quiet.
  if (w.prs.some(p => p.snapshot?.state === "OPEN") || state.status === "waiting" || followUpObligations(w).some(o => o.status === "working" || o.status === "waiting")) return "waiting";
  return "quiet";
}

/**
 * A flagged agent's headline with everything its workspace adds when it is the main agent: the workspace's items, its
 * outside run and its Done-check line (finishLine). Home's and the sidebar's rows, inbox_list and the Overseer's
 * transcript read this one, so an agent's line is the same on every surface (invariant 249).
 */
export function rowFlagHeadline(row: Pick<InboxRow, "agentId" | "needs" | "snooze" | "brief">, w: Workspace | undefined | null, now: number): Headline | null {
  const main = !!w && w.mainAgentId === row.agentId;
  return flagHeadline(row, now, main ? withoutBriefQuestions(needsYou(w!, now), row) : [], main ? w!.outsideRun : null, main ? finishLine(w, now) : null, main ? plainFinishLine(w, now) : null);
}

/** Build every group from the inbox rows, Follow-up's tracked workspaces and Paseo's workspace list. */
export function buildHome(input: { rows: InboxRow[]; tracked: Workspace[]; paseo: PaseoWorkspaceLite[]; now: number; sort?: SortMode; priorities?: readonly Priority[]; hidden?: readonly string[];
  /** The machine-wide hold line (autoSendHold in shared/sending.ts), null when auto-sends aren't held. */
  hold?: string | null;
  /** The machine holds auto-sends without a line to show (the agent tools): queued Sending rows still say so. */
  autoSendsHeld?: boolean;
  /** Decision Q8: how many raised Linear issues are in Needs you (the worker's count, on the home feed). */
  raised?: number;
  /** Each workspace's first live Compass note as one line (the worker's, with the priorities). */
  compass?: Readonly<Record<string, string>>;
  /** Your questions (the home feed's `context`): an unread answer is a Needs-you row, a question asking is the row's line. */
  questions?: readonly ContextRequest[] }): HomeModel {
  const held = !!input.hold || !!input.autoSendsHeld;
  // Workspaces Follow-up keeps off the list (the Overseer's own): no row, no count.
  const hidden = new Set(input.hidden ?? []);
  const rows = input.rows.filter(r => !r.workspaceId || !hidden.has(r.workspaceId));
  const { now } = input;
  const sort = input.sort ?? DEFAULT_SORT;
  const fresh = freshPriorities(input.priorities ?? [], now);
  const tracked = new Map(input.tracked.filter(w => !w.archived && !hidden.has(w.id)).map(w => [w.id, w]));
  const paseo = new Map(input.paseo.filter(w => !hidden.has(w.id)).map(w => [w.id, w]));
  const project = (id: string | null) => id ? paseo.get(id)?.project ?? null : null;
  const out: Workstream[] = [];
  const covered = new Set<string>();
  /** Any root agent per workspace, so a workspace row can still show the agent's tail. */
  const anyAgent = new Map<string, string>();

  const archived = new Set(input.tracked.filter(w => w.archived).map(w => w.id));
  // answering-is-optimistic: a brief whose questions are all answered resolves here as the worker resolves it, so the
  // row moves with the question the moment it is answered (shared/optimistic-answers.ts).
  for (const raw of rows) {
    const row = withSettledBrief(raw, raw.workspaceId ? tracked.get(raw.workspaceId) : undefined);
    if (row.workspaceId && !anyAgent.has(row.workspaceId)) anyAgent.set(row.workspaceId, row.agentId);
    const section = sectionOf(row, now);
    // briefs-from-closed-agents: a flag nobody can act on leaves the list; a closed agent's old ask folds into Older.
    const fate = section === "needs" ? flagFate(row, now, !!row.workspaceId && archived.has(row.workspaceId)) : "show";
    if (fate === "drop") continue;
    const w = row.workspaceId ? tracked.get(row.workspaceId) : undefined;
    // Paseo's live workspace list names the workspace (a rename shows at once); the inbox's copy can be a minute old.
    const live = row.workspaceId && row.workspaceTitle ? paseo.get(row.workspaceId)?.name : undefined;
    const t = rowTitle(live ? { ...row, workspaceTitle: live } : row);
    const base = { key: `agent:${row.agentId}`, agentId: row.agentId, workspaceId: row.workspaceId, title: t.primary, agent: t.agent, project: project(row.workspaceId), readyToArchive: false };
    // A helper's or delegated child's quiet finish: no row; the workspace's row (or the parent) reports for it.
    if (section === "needs" && quietFinish(row, w?.mainAgentId)) continue;
    if (section === "needs") {
      // The workspace's items go with its main agent's flag; another root agent's flag stands on its own.
      const items = w && w.mainAgentId === row.agentId ? withoutBriefQuestions(needsYou(w, now), row) : [];
      const h = rowFlagHeadline(row, w, now);
      if (!h) continue;
      // a-headline-says-only-what-is-new: the row's chip names its PR, so the line drops that ref ("on #240").
      const chip = prChip(w);
      // An Older row never carries a live workspace item: with one, it stays in Needs you.
      const group = fate === "older" && !(w && needsYou(w, now).length) ? "older" : "needs";
      out.push(make({ ...base, group, tier: tierOf(h.key), icon: HEADLINE_ICON[h.key], tone: HEADLINE_TONE[h.key], ...headWords(h, chip?.label), badges: badges({ headline: h, row, workspace: w, items }), pr: chip, at: askedAt(h, items, w) ?? row.needs!.since,
        chips: group === "needs" ? chipsOf(h.key, row.agentId, w, w ? needsYou(w, now) : [], row.brief, chip) : null }));
      if (row.workspaceId) covered.add(row.workspaceId);
    } else if (section === "later") {
      const h = flagHeadline({ ...row, snooze: null }, now);
      out.push(make({ ...base, group: "later", tier: null, icon: "AlarmClock", tone: "muted", ...(h ? headWords(h, prChip(w)?.label) : { word: null, line: "" }), badges: [], pr: prChip(w), at: row.needs?.since ?? null, wakeAt: row.snooze?.until ?? null }));
      if (row.workspaceId) covered.add(row.workspaceId);
    } else if (section === "running") {
      const sending = w && w.mainAgentId === row.agentId ? sendingOf(w, now, { held }) : null;
      if (sending) out.push(make({ ...base, group: "sending", tier: null, icon: sendingIcon(sending), tone: "running", word: null, line: sending.line, ...asDrawn({ word: null, line: sending.line }, null, plainSending(sending, w!, now).line), badges: [], pr: prChip(w), at: sending.state === "sent" ? sending.when ?? row.lastActivityAt : row.lastActivityAt, sendNow: sendNowOf(sending) }));
      else out.push(make({ ...base, group: "running", tier: null, icon: row.resumesAt ? "CirclePause" : "LoaderCircle", tone: "running",
        word: null, ...(row.resumesAt ? { line: "Paused at the usage limit" } : agentLine(w, row.agentId, row, now, "Working")), badges: [], pr: prChip(w), at: row.lastActivityAt }));
      // running-and-needs-you-are-separate: a running agent never hides what its workspace asks of the developer (an
      // approved PR to merge, a question). The workspace's own row goes to Needs you below, with "· N running", and
      // this Working row folds into it (invariant 240). 2026-12-03: an approved PR read as a plain Working row.
      if (row.workspaceId && !(w && activeNeeds(w, now).length)) covered.add(row.workspaceId);
    }
  }

  for (const w of tracked.values()) {
    if (covered.has(w.id) || !w.enable_tracking) continue;
    covered.add(w.id);
    const base = { key: `ws:${w.id}`, agentId: w.mainAgentId, workspaceId: w.id, title: paseo.get(w.id)?.name || w.title, agent: null, project: project(w.id) };
    const items = needsYou(w, now);
    const group = trackedGroup(w, now);
    const h = workspaceHeadline(items);
    // Later on the workspace's own needs: it waits in Later until its time or a new need.
    if (group === "later" && h) {
      out.push(make({ ...base, group: "later", tier: null, icon: "AlarmClock", tone: "muted", ...wsWords(h, prChip(w)?.label), badges: [], pr: prChip(w), at: w.updatedAt, wakeAt: w.snooze?.until ?? null, readyToArchive: false }));
      continue;
    }
    if (group === "needs" && h) {
      // A fresh install's backlog (invariant 203) waits for the developer's Send per workspace; Needs you shows those
      // workspaces behind one line, so 40 of them never read as 40 asks (invariant 249).
      const backlog = items.every(i => i.kind === "send" && i.backlog) ? items.reduce((n, i) => n + (i.kind === "send" ? i.tasks.length : 0), 0) : 0;
      out.push(make({ ...base, group: "needs", tier: tierOf(h.key), icon: HEADLINE_ICON[h.key], tone: HEADLINE_TONE[h.key], ...wsWords(h, prChip(w)?.label),
        badges: badges({ headline: h, workspace: w, items }), pr: prChip(w), at: askedAt(h, items, w) ?? w.updatedAt, readyToArchive: false, chips: chipsOf(h.key, null, w, items, null, prChip(w)), ...(backlog ? { backlog } : {}) }));
      continue;
    }
    const sending = group === "sending" ? sendingOf(w, now, { held }) : null;
    const state = summary(w, now);
    const live = liveLine(w, now);
    // A row that draws the live line, as data and as drawn (the agent's own line wins over both, as before).
    const liveWords = () => { const data = agentLine(w, w.mainAgentId, undefined, now, live.text, true); return { word: null, ...data, ...asDrawn({ word: null, line: data.line }, null, agentLine(w, w.mainAgentId, undefined, now, plainLive(w, now).text, true).line) }; };
    if (sending) out.push(make({ ...base, group: "sending", tier: null, icon: sendingIcon(sending), tone: "running", word: null, line: sending.line, ...asDrawn({ word: null, line: sending.line }, null, plainSending(sending, w, now).line), badges: [], pr: prChip(w), at: sending.state === "sent" ? sending.when : w.updatedAt, readyToArchive: false, sendNow: sendNowOf(sending) }));
    else if (group === "running") out.push(make({ ...base, group: "running", tier: null, icon: "LoaderCircle", tone: "running", ...liveWords(), badges: [], pr: prChip(w), at: w.updatedAt, readyToArchive: false }));
    else if (state.status === "done") out.push(make({ ...base, group: "quiet", tier: null, icon: "CircleCheck", tone: "success", word: null, line: w.completion?.summary ?? "Done", badges: [], pr: prChip(w), at: w.completion?.declaredAt ?? w.updatedAt, readyToArchive: true }));
    else if (group === "waiting") out.push(make({ ...base, group: "waiting", tier: null, icon: "Clock", tone: "muted", ...liveWords(), badges: badges({ headline: null, workspace: w, items }), pr: prChip(w), at: w.updatedAt, readyToArchive: false }));
    else out.push(make({ ...base, group: "quiet", tier: null, icon: "Circle", tone: "muted", word: null, line: live.text, ...asDrawn({ word: null, line: live.text }, null, plainLive(w, now).text), badges: [], pr: prChip(w), at: w.updatedAt, readyToArchive: false }));
  }

  for (const p of paseo.values()) {
    if (covered.has(p.id)) continue;
    out.push(make({ key: `ws:${p.id}`, agentId: anyAgent.get(p.id) ?? null, workspaceId: p.id, title: p.name, agent: null, project: p.project, group: "quiet", tier: null,
      icon: "Circle", tone: "muted", word: null, line: "", badges: [], pr: null, at: p.activityAt, readyToArchive: false }));
  }

  // Your questions: an unread answer puts its workspace's row in Needs you as its lowest tier (Q172 C=a) unless the row
  // already needs the developer for something louder; a question still asking is the row's line, never Needs you.
  if (input.questions?.length) {
    for (const [id, q] of questionsByWorkspace(input.questions)) {
      if (hidden.has(id)) continue;
      const w = tracked.get(id);
      const i = out.findIndex(s => s.key === `ws:${id}`) >= 0 ? out.findIndex(s => s.key === `ws:${id}`)
        : w ? out.findIndex(s => s.key === `agent:${w.mainAgentId}`) : -1;
      const at = i >= 0 ? i : out.findIndex(s => s.workspaceId === id);
      if (at < 0) continue;
      const row = out[at];
      if (row.group === "needs" || row.group === "later") continue;
      const answer = q.unread[0];
      if (answer) out[at] = make({ ...stripSig(row), plain: undefined, group: "needs", tier: ANSWER_TIER, icon: "MessageSquareReply", tone: "warning", word: "Answer", line: questionLine(answer.ask), at: answer.settledAt ?? answer.askedAt, readyToArchive: false });
      else if (q.asking[0]) out[at] = make({ ...stripSig(row), plain: undefined, line: `Asking · ${questionLine(q.asking[0].ask)}` });
    }
  }

  // One row per workspace (invariant 240): a workspace in Needs you keeps its other root agents' Working rows off the
  // list; they run, and its Needs-you row says so with its count. Sending rows stay: they say what is about to be sent.
  const needing = new Set(out.filter(s => s.group === "needs" && s.workspaceId).map(s => s.workspaceId!));
  const listed = needing.size ? out.filter(s => !(s.group === "running" && s.workspaceId && needing.has(s.workspaceId))) : out;
  const running = runningIn(rows, tracked.values());
  // The mark says an agent really runs (invariant 240, one-ask-reads-the-same-everywhere): another root agent's own row
  // counts only that agent, and a Finished row whose agent is idle carries none ("Finished · No ask stated · 1 running"
  // read as the finished agent running). The row that speaks for the workspace keeps the workspace's count.
  const runs = new Map(rows.map(r => [r.agentId, agentRunning(r)]));
  const runningMarkOf = (s: Workstream, w: Workspace | undefined): number => {
    if (!s.agentId) return runningOf(running, s);
    const own = runs.get(s.agentId) ? 1 : 0;
    if (s.word?.startsWith(HEADLINE_WORD.finished) && !own) return 0;
    return w && s.agentId !== w.mainAgentId ? own : runningOf(running, s);
  };

  // Facts the sorts read: latest activity, importance, deadlines and fresh external priorities.
  const lastActivity = new Map<string, string>();
  const bump = (key: string | null, at: string | null | undefined) => { if (key && at && (!lastActivity.has(key) || lastActivity.get(key)! < at)) lastActivity.set(key, at); };
  for (const r of rows) { bump(r.workspaceId, r.lastActivityAt); bump(`agent:${r.agentId}`, r.lastActivityAt); }
  for (const p of paseo.values()) bump(p.id, p.activityAt);
  for (const w of tracked.values()) bump(w.id, w.updatedAt);
  // A priority is per workspace, its reason about one row: only that row shows it (`row-lines-own-row`).
  const rowsOf = new Map<string, Workstream[]>();
  for (const s of listed) if (s.workspaceId) rowsOf.set(s.workspaceId, [...rowsOf.get(s.workspaceId) ?? [], s]);
  const owner = new Map([...fresh.byWorkspace].map(([id, p]) => [id, priorityRow(p, rowsOf.get(id) ?? [], tracked.get(id)?.mainAgentId ?? null)]));
  // A Compass line belongs to the row a whole-workspace reason would: the workspace's own row or its main agent's.
  const noteOwner = new Map(Object.keys(input.compass ?? {}).map(id => [id, owner.get(id) ?? priorityRow({ workspaceId: id }, rowsOf.get(id) ?? [], tracked.get(id)?.mainAgentId ?? null)]));
  const finished: Workstream[] = listed.map(s => {
    const w = s.workspaceId ? tracked.get(s.workspaceId) : undefined;
    const p = s.workspaceId && owner.get(s.workspaceId) === s.key ? fresh.byWorkspace.get(s.workspaceId) : undefined;
    const activityAt = [s.at, lastActivity.get(s.key) ?? null, s.workspaceId ? lastActivity.get(s.workspaceId) ?? null : null].filter((x): x is string => !!x).sort().at(-1) ?? null;
    const urgent = !!w?.questions.some(q => questionOpen(q) && !!q.big);
    const due = w ? followUpObligations(w).filter(o => !finishedTask(o)).map(o => taskSchedule(o, w, now).dueAt).filter((x): x is string => !!x).sort()[0] ?? null : null;
    const priority = p ? { score: p.score, reason: p.reason, source: p.sources[0] ? { kind: p.sources[0].kind, label: p.sources[0].label } : null } : null;
    // Rule 5 of main-agent claims: a quiet badge for a day after an agent or Follow-up changed the main agent.
    // Last in line, so it never pushes out a badge that asks for something.
    const badges = w && recentMainChange(w, now) ? [...s.badges, { text: "Main agent changed", tone: "muted" as const }].slice(0, 2) : s.badges;
    const compass = s.workspaceId && noteOwner.get(s.workspaceId) === s.key ? input.compass![s.workspaceId] : null;
    const n = runningMarkOf(s, w);
    return make({ ...stripSig(s), badges, activityAt, urgent, due, priority, compass, ...(n ? { running: n } : {}) });
  });
  const byGroup = new Map<HomeGroupId, Workstream[]>(HOME_GROUPS.map(g => [g, []]));
  for (const s of finished) byGroup.get(s.group)!.push(s);
  for (const id of HOME_GROUPS) byGroup.set(id, sortGroup(byGroup.get(id)!, sort, id, fresh.byWorkspace));
  const groups = HOME_GROUPS.map(id => ({ id, title: GROUP_TITLE[id], items: byGroup.get(id)! })).filter(g => g.items.length > 0);
  const hold = input.hold && byGroup.get("sending")!.length ? input.hold : null;
  return { groups, needs: groupLines(byGroup.get("needs")!), running: new Set(finished.filter(s => s.running || s.group === "running").map(s => s.workspaceId ?? s.key)).size, byKey: new Map(finished.map(s => [s.key, s])), hold, sort, rankedAt: fresh.rankedAt, priorities: fresh.byWorkspace, ...(input.raised ? { raised: input.raised } : {}) };
}

/** One group in a sort's order. Quiet folds by project; each fold keeps the chosen order. */
function sortGroup(items: Workstream[], sort: SortMode, id: HomeGroupId, priorities: Map<string, Priority>): Workstream[] {
  const sorted = sortItems(items, sort, id, priorities);
  return id === "quiet" ? [...sorted].sort((a, b) => (a.project ?? "￿").localeCompare(b.project ?? "￿")) : sorted;
}

/**
 * The same model in another surface's order (the sidebar view keeps its own sort, `sidebar_sort`): only each group's
 * order changes, never a row, so it costs a sort, not a build (one-home-model-per-change). The same sort returns the
 * model itself, so a sidebar in Home's order shares Home's arrangement too.
 */
export function resortHome(model: HomeModel, sort: SortMode): HomeModel {
  if (model.sort === sort) return model;
  const priorities = model.priorities ?? new Map<string, Priority>();
  return { ...model, sort, groups: model.groups.map(g => ({ ...g, items: sortGroup(g.items, sort, g.id, priorities) })) };
}

/**
 * The status at a glance: one count per group (and ready to archive). Home's strip, the navigator, the sidebar badge
 * and the brief headline all read this, so they never disagree.
 */
export type HomeCounts = Record<HomeGroupId, number> & { archivable: number };
/**
 * How many lines a group's rows make (invariant 249): every row one, except a fresh install's backlog, whose rows are
 * one line together (`backlog`). Every count of a group (the strip, the header, the badges, the brief) reads this.
 */
export const groupLines = (items: readonly Pick<Workstream, "backlog">[]): number => {
  let n = 0, backlog = false;
  for (const s of items) { if (s.backlog) backlog = true; else n++; }
  return n + (backlog ? 1 : 0);
};
export function homeCounts(model: Pick<HomeModel, "groups" | "raised">): HomeCounts {
  const out = Object.fromEntries(HOME_GROUPS.map(g => [g, 0])) as HomeCounts;
  out.archivable = 0;
  for (const g of model.groups) { out[g.id] = groupLines(g.items); if (g.id === "quiet") out.archivable = g.items.filter(s => s.readyToArchive).length; }
  out.needs += model.raised ?? 0;
  return out;
}

/** Needs you: tier, then the longest wait first, then key for a stable order. */
export function compareNeedsItems(a: Pick<Workstream, "tier" | "at" | "key">, b: Pick<Workstream, "tier" | "at" | "key">): number {
  return (a.tier ?? 4) - (b.tier ?? 4) || (a.at ?? "￿").localeCompare(b.at ?? "￿") || a.key.localeCompare(b.key);
}

/** "Sign off & next" inside Home: the top of Needs you that isn't the row just handled. */
export function nextNeeds(model: HomeModel, after: string | null): Workstream | null {
  return model.groups.find(g => g.id === "needs")?.items.find(s => s.key !== after) ?? null;
}

/** Quiet, folded by project. Projects with the most recent activity first. */
export function quietFolds(items: Workstream[]): { project: string; items: Workstream[]; archivable: number }[] {
  const by = new Map<string, Workstream[]>();
  for (const s of items) { const k = s.project ?? "Other"; by.set(k, [...by.get(k) ?? [], s]); }
  return [...by.entries()].map(([project, list]) => ({ project, items: list, archivable: list.filter(s => s.readyToArchive).length }))
    .sort((a, b) => b.items.length - a.items.length || a.project.localeCompare(b.project));
}

// ---------- the brief pane and the log ----------

/** The end of the last workday before `now` (18:00 local), skipping weekends: "since you were last here". */
export function lastWorkdayEnd(now: number): number {
  const d = new Date(now);
  d.setHours(18, 0, 0, 0);
  do d.setDate(d.getDate() - 1); while (d.getDay() === 0 || d.getDay() === 6);
  return d.getTime();
}

export type LogLine = Activity & { workspaceId: string; workspaceTitle: string; agentId: string };
/** What Follow-up did on its own (repairs it sent and how they went, recoveries), newest first. Nothing the developer did. */
export function followUpLog(workspaces: Workspace[], since: number): LogLine[] {
  const own = /^(sent|done|stopped|recovery):/;
  return workspaces.filter(w => !w.archived).flatMap(w => activity(w).filter(a => own.test(a.key) && Date.parse(a.at) >= since)
    .map(a => ({ ...a, key: `${w.id}:${a.key}`, workspaceId: w.id, workspaceTitle: w.title, agentId: w.mainAgentId })))
    .sort((a, b) => Date.parse(b.at) - Date.parse(a.at) || a.key.localeCompare(b.key));
}

export type BriefPaneModel = {
  headline: string;
  /** The row the headline points at, so the pane can offer it as the first move. */
  first: Workstream | null;
  waiting: string | null;
  cleared: string | null;
  away: { count: number; top: LogLine[] };
  counts: HomeCounts;
};

const MOVE: Partial<Record<HeadlineKey, string>> = {
  permission: "It's waiting on a permission.", error: "It stopped on an error.", paused: "It's paused until you look.", blocked: "Follow-up is blocked on it.",
  decision: "The agent is blocked on your answer.", question: "The agent is waiting on your answer.", merge: "It's approved and ready to merge.",
  reviewers: "Its PR has no reviewers yet.", repairs: "Fixes are ready to send.", finish: "It's not yet confirmed finished: an agent can check.", review: "It has review feedback.", action: "It needs something only you can do.",
  finished: "It finished and is waiting for your sign-off.", pr_closed: "Its PR closed without merging.", pr_merged: "Its PR merged.",
};
const keyOfWord = (word: string | null): HeadlineKey | null => (Object.entries(HEADLINE_WORD).find(([, w]) => w === word)?.[0] as HeadlineKey | undefined) ?? null;

/** Brief pane v0 (design §4): a headline that names the first move, the waiting note, what cleared, Done while away. */
/** `counts`: Home's status counts as the list shows them (arrangedCounts), the one Needs-you number; absent, the model's own. */
export function briefPane(input: { model: HomeModel; rows: InboxRow[]; tracked: Workspace[]; now: number; counts?: HomeCounts }): BriefPaneModel {
  const { model, rows, tracked, now } = input;
  const since = lastWorkdayEnd(now);
  const get = (id: HomeGroupId) => model.groups.find(g => g.id === id)?.items ?? [];
  const needs = get("needs"), sending = get("sending"), waiting = get("waiting");
  // invariant 240: "N running" counts every workspace with a running agent, whichever group it's in.
  const running = model.running ?? get("running").length;
  const first = needs[0] ?? null;
  let headline: string;
  if (first) {
    const key = keyOfWord(first.word);
    // The one Needs-you number (invariant 249): the brief line beside this headline says the same count.
    const total = input.counts?.needs ?? needs.length;
    const more = total > 1 ? ` ${plural(total - 1, "other thing", "other things")} after that.` : "";
    headline = `Start with ${first.title}. ${(key && MOVE[key]) ?? "It needs you."}${more}`;
  } else headline = sending.length || running
    ? `Nothing needs you. ${[running ? `${running} running` : "", sending.length ? `${sending.length} sending` : ""].filter(Boolean).join(", ")}.`
    : "Nothing needs you.";
  const oldestWait = waiting[0];
  const waitingNote = oldestWait ? `${oldestWait.title}${oldestWait.pr ? ` (${oldestWait.pr.label})` : ""}: ${drawnRow(oldestWait).line || "waiting"}${waiting.length > 1 ? `, and ${waiting.length - 1} more waiting on others` : ""}.` : null;
  const merged = tracked.flatMap(w => w.prs).filter(p => p.snapshot?.state === "MERGED" && p.snapshot.mergedAt && Date.parse(p.snapshot.mergedAt) >= since).length;
  const signed = rows.filter(r => r.signedOffAt && Date.parse(r.signedOffAt) >= since).length;
  const cleared = merged || signed ? [merged ? `${plural(merged, "PR")} merged` : "", signed ? `${signed} signed off` : ""].filter(Boolean).join(", ") : null;
  const log = followUpLog(tracked, since);
  return { headline, first, waiting: waitingNote, cleared, away: { count: log.length, top: log.slice(0, 4) },
    counts: input.counts ?? homeCounts(model) };
}

/** "Mon 18:00": when "since you were away" starts, for the pane's labels. */
export function sinceLabel(now: number): string {
  const d = new Date(lastWorkdayEnd(now));
  return `${d.toLocaleDateString([], { weekday: "short" })} ${d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", hour12: false })}`;
}

// ---------- the detail pane ----------

/**
 * One step of "Chat". `you` is only ever the developer's own message; every other user-role message (another
 * agent, a child's finish notification, Follow-up's batch or answer, an Overseer forward) is a `message` with `from`,
 * its envelope stripped. See shared/message-sender.ts.
 */
export type TailStep = { kind: "you" | "agent" | "tool" | "error"; text: string; failed?: boolean } | { kind: "message"; from: string; text: string };
type TimelineItem = { type: string; text?: string; message?: string; name?: string; status?: string; detail?: Record<string, unknown> | null; error?: unknown; agentMessage?: { event?: string; sender?: { title?: string }; text?: unknown } };

/** A user-role message as a step: You for the developer, "From …" for anyone else, nothing for system text. */
export function userStep(text: string): TailStep | null {
  const s = messageSender(text);
  if (s.kind === "developer") return s.text ? { kind: "you", text: s.text } : null;
  const from = senderLabel(s);
  // A batch or recovery opens with its own header ("Follow-up batch b-7", the message's own text), which the label already says.
  const body = s.kind === "follow-up" && (s.what === "batch" || s.what === "recovery") ? s.text.split("\n").slice(1).join("\n").trim() || s.text : s.text;
  return from && body ? { kind: "message", from, text: body } : null;
}
/** Paseo 0.15+ projects an agent's message into an `agent_message` tool call: the same "From …" row as its envelope. */
function projectedAgentStep(it: TimelineItem): TailStep | null {
  const m = it.agentMessage ?? { text: it.detail?.text };
  if (!m || typeof m.text !== "string" || !m.text.trim()) return null;
  const event = (["finished", "errored", "permission-required", "closed"] as const).find(e => e === m.event) ?? "message";
  const from = senderLabel({ kind: "agent", event, agentId: "", title: m.sender?.title?.trim() || null, text: m.text })!;
  // A projected finish notification still carries its "<agent-response>" wrapper: show only the child's reply.
  const text = event === "message" ? m.text.trim() : notificationText(m.text);
  return text ? { kind: "message", from, text } : null;
}
/**
 * The agent's last `n` steps for "Recent · last N steps": messages, one-line tool calls and errors. Reasoning,
 * todos and plugin rows (the brief card itself) are left out; the pane shows the brief above.
 */
export function tailSteps(items: TimelineItem[], n = 6): TailStep[] {
  const out: TailStep[] = [];
  // Follow-up's hook feedback and the bookkeeping the agent did in answer to it are not the agent's work.
  for (const it of workItems(items)) {
    if (it.type === "user_message" && it.text) { const step = userStep(it.text); if (step) out.push(step); }
    else if (it.type === "tool_call" && (it.agentMessage || it.name === "agent_message")) { const step = projectedAgentStep(it); if (step) out.push(step); }
    else if (it.type === "assistant_message" && it.text) {
      // Streaming arrives as several chunks of one message: join consecutive agent text.
      const last = out.at(-1);
      if (last?.kind === "agent") last.text += it.text; else out.push({ kind: "agent", text: it.text });
    } else if (it.type === "tool_call") {
      const d = it.detail ?? {};
      const what = [d.command, d.filePath, d.path, d.url, d.query, d.pattern].find(v => typeof v === "string" && v.trim()) as string | undefined;
      // MCP tools read by their own name: "mcp__follow-up__send_to_agent" and "mcp__paseo__follow_send_to_agent" are "send_to_agent".
      out.push({ kind: "tool", text: `${(it.name ?? "Tool").replace(/^mcp__.+?__/, "").replace(/^follow_/, "")}${what ? ` · ${what.split("\n")[0]}` : ""}`, failed: it.status === "failed" || !!it.error });
    } else if (it.type === "error" && it.message) out.push({ kind: "error", text: it.message });
  }
  return out.slice(-n);
}

export type PaneInput = {
  /** Pending permission prompts on the agent. */
  permissions: number;
  /** The open brief has decisions with options: the options are the move. */
  decisions: boolean;
  /** The workspace's own items (merge, reviewers, send, hold…). */
  items: NeedItem["kind"][];
  flagged: boolean;
  hasAgent: boolean;
};
export type PaneButton = "allow" | "deny" | "sign_off" | "sign_off_next" | "later" | "open_full" | "reply";
/**
 * Which buttons the detail pane shows and the one that is filled (design §6: only one filled primary on screen).
 * A permission's Allow wins, then a workspace item's own primary (Resume, Send repairs), then decision options
 * (outlined, so none is filled), else Sign off.
 */
export function paneButtons(p: PaneInput): { buttons: PaneButton[]; primary: PaneButton | "item" | null } {
  const buttons: PaneButton[] = [];
  if (p.permissions) buttons.push("deny", "allow");
  if (p.flagged) buttons.push("sign_off", "sign_off_next", "later");
  buttons.push("open_full");
  if (p.hasAgent) buttons.push("reply");
  const primary = p.permissions ? "allow"
    : p.items.some(k => k === "hold" || k === "send") ? "item"
    : p.decisions ? null
    : p.flagged ? "sign_off" : null;
  return { buttons, primary };
}

/** Two lines say the same thing (trimmed, case-insensitive, ignoring trailing punctuation): show only one of them. */
export function sameText(a: string | null | undefined, b: string | null | undefined): boolean {
  const n = (x: string | null | undefined) => (x ?? "").trim().replace(/[.!?…:;,\s]+$/u, "").replace(/\s+/g, " ").toLowerCase();
  return !!n(a) && n(a) === n(b);
}
