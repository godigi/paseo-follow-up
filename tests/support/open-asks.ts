// Fictional fixtures for every-open-question-keeps-its-workspace-in-needs-you: one workspace, its questions, its agents'
// inbox rows, and Home's model, deck and digest over them. Shared by the open-questions tests.
import assert from "node:assert/strict";
import { needsYou } from "../../shared/attention";
import { buildHome, type HomeModel, type Workstream } from "../../shared/home";
import { deckCards, type DeckCard } from "../../shared/catch-up";
import { workstreams } from "../../shared/overseer";
import { questionSchema, type Question } from "../../shared/questions";
import type { InboxRow } from "../../shared/inbox";
import type { State, Workspace } from "../../shared/model";
import type { OutsideRun } from "../../shared/outside-run";
import { clock, pr, snapshot, workspace } from "../fixtures";

export const at = (min: number) => new Date(clock + min * 60_000).toISOString();
export const NOW = clock + 180 * 60_000;
export const W = "acme-ops", MAIN = "main-agent", HELPER = "helper-agent", OTHER_ROOT = "other-agent";

export const question = (id: string, patch: Record<string, unknown> = {}): Question => questionSchema.parse({
  id, title: `Decide ${id} for the rollout`, question: `Which way for ${id}?`, askedBy: MAIN, askedAt: at(Number(id.slice(1))),
  mode: "work-around", recommended: "A", options: [{ letter: "A", label: "Now" }, { letter: "B", label: "Next week" }], ...patch,
});
export const answered = (id: string, state: string, when = 63, patch: Record<string, unknown> = {}) => question(id, {
  answer: { choice: "A", at: at(when), by: "developer", delivery: { state, to: MAIN, messageId: state === "copied" || state === "in-chat" ? null : `m-${id}`, at: at(when), reason: state === "failed" ? "The agent is gone." : null }, ...patch },
});
export const FOUR = ["Q3", "Q4", "Q6", "Q7"];
/** Four open questions, and an earlier one (Q5) answered and delivered after the flag first rose. */
export const ops = (patch: Partial<Workspace> = {}): Workspace => workspace({ id: W, title: "acme ops", mainAgentId: MAIN, contributorAgentIds: [HELPER, OTHER_ROOT], prs: [],
  questions: [...FOUR.map(id => question(id)), answered("Q5", "sent")], updatedAt: at(120), ...patch });
/** One open question, nothing else. */
export const one = (patch: Partial<Workspace> = {}) => ops({ questions: [question("Q3")], ...patch });
export const flag = (since: number, reason = "finished") => ({ reasons: [{ reason: reason as never, at: at(since), detail: "Asks for decisions", dedupeKey: reason }], since: at(since) });
export const row = (agentId: string, patch: Partial<InboxRow> = {}): InboxRow => ({ agentId, workspaceId: W, title: agentId === MAIN ? "Main" : "Helper", workspaceTitle: "acme ops", multiRoot: true, status: "idle", delegatedFrom: null, resumesAt: null,
  lastActivityAt: at(100), needs: null, snooze: null, signedOffAt: null, undoable: false, seq: 1, muteTurn: false, enable_finish_flags: true, brief: null, ...patch });
export const brief = (ids: string[], patch: Record<string, unknown> = {}) => ({ kind: "decision" as const, source: "agent" as const, state: "open" as const, ask: "Four decisions on the rollout", questionIds: ids, at: at(120), ...patch });
export const mainFlagged = (patch: Partial<InboxRow> = {}) => row(MAIN, { needs: flag(0), brief: brief([...FOUR].reverse()), ...patch });
export const running = (agentId = HELPER) => row(agentId, { status: "running", turnStartedAt: at(150) });
export const ready = () => pr({ snapshot: snapshot({ reviewDecision: "APPROVED", graphiteMergeStatus: "READY_TO_MERGE", checksPending: false }) });
/** A hold: the workspace's own need that a Later may move. */
export const HOLD = "Paused after 3 failed sends";
export const run = (patch: Partial<OutsideRun> = {}, asked = at(3)): OutsideRun => ({ plugin: "Progress", title: "Checkout coupons", now: "Ticket 03", done: 2, total: 6, stuck: [], outputs: [], finished: null, agentId: MAIN, startedAt: at(1), updatedAt: at(2),
  asks: [{ id: "Q1", title: "Coupon stacking", question: "Can two coupons stack?", options: [{ letter: "A", label: "No" }], recommend: "A", big: null, background: null, mode: "work-around", askedBy: MAIN, askedAt: asked, answeredThere: null }], ...patch });

export const state = (w: Workspace): State => ({ version: 1, workspaces: [w] } as State);
export const home = (rows: InboxRow[], w: Workspace, now = NOW) => buildHome({ rows, tracked: [w], paseo: [], now });
export const group = (m: HomeModel, id: string) => m.groups.find(g => g.id === id)?.items ?? [];
export const needsRows = (m: HomeModel) => group(m, "needs");
export const askKeys = (s: Workstream) => (s.owns ?? []).filter(k => k.startsWith("question:") || k.startsWith("answer:")).sort();
/** The Needs-you rows that own a question or an answer. */
export const owners = (m: HomeModel) => needsRows(m).filter(s => askKeys(s).length).map(s => s.key);
/** Every ask in these needs is owned by exactly one row, in Needs you. */
export function ownedOnce(m: HomeModel, keys: string[]) {
  for (const key of keys) assert.deepEqual([...m.byKey.values()].filter(s => s.owns?.includes(key)).map(s => s.group), ["needs"], `${key} has one owner row, in Needs you`);
}
export const deck = (rows: InboxRow[], w: Workspace, now = NOW): DeckCard[] => deckCards({ model: home(rows, w, now), rows, items: () => needsYou(w, now) });
export const digest = (rows: InboxRow[], w: Workspace) => workstreams({ rows, tracked: [w], paseo: [], now: NOW }).find(r => r.workspaceId === W)!;
export const cardKeys = (cards: DeckCard[]) => cards.map(c => c.key);
export const questionCards = (cards: DeckCard[]) => cardKeys(cards.filter(c => c.kind === "question"));
export const keys = (ids: string[]) => ids.map(id => `ws:${W}|${id}`);
