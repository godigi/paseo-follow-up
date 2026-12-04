// Fictional fixtures for an-outside-answer-names-the-ask-it-saw: two asks under one id and option letter ("Progress
// Q1", asked at 10:03 and asked again at 11:30), the tokens a screen showing either would send, and a real engine over
// a test queue whose reader serves whichever run is current. Shared by the open-questions tests.
import assert from "node:assert/strict";
import { Engine, type Gateway, type Runtime } from "../../server/engine";
import { Store } from "../../server/store";
import { ConversationGone, DeliveryDeferred } from "../../server/delivery";
import { outsideQuestions, type OutsideAnswer, type OutsideRun } from "../../shared/outside-run";
import type { Workspace } from "../../shared/model";
import { workspace } from "../fixtures";
import { at, MAIN, run, W } from "./open-asks";
import { testQueue } from "./queue";
import { rm, tempDir, testStore } from "./store-temp-dir";

export const QID = "Progress Q1";
/** 10:03. */
export const A = at(3);
/** 11:30. */
export const B = at(90);
const ASKS: Record<string, string> = { [A]: "Can two coupons stack?", [B]: "Can two vouchers stack?" };
export const runAt = (askedAt: string): OutsideRun => {
  const base = run({}, askedAt);
  return { ...base, asks: [{ ...base.asks[0]!, question: ASKS[askedAt] ?? "Can two gift cards stack?", options: [{ letter: "A", label: "No" }, { letter: "B", label: "Yes" }] }] };
};
/** The ask a screen shows (`ask`) and, once answered, the record it shows (`delivery`). */
export const askToken = (askedAt: string) => `${QID}|${askedAt}`;
export function deliveryToken(w: Workspace): string {
  const q = outsideQuestions(w).find(q => q.id === QID)!;
  const d = q.answer!.delivery;
  return `${q.id}|v2|${d.state}|${q.answer!.at}|${d.at}|${d.messageId ?? ""}|${q.askedAt}`;
}
export const record = (askedAt: string, state: OutsideAnswer["answer"]["delivery"]["state"], when: string, patch: Partial<OutsideAnswer["answer"]> = {}): OutsideAnswer => ({
  questionId: QID, askedAt, comeback: null,
  answer: { choice: "A", at: when, by: "developer", delivery: { state, to: MAIN, messageId: state === "copied" || state === "in-chat" ? null : `m-${when}`, at: when, reason: state === "failed" ? "The agent is gone." : null }, ...patch },
});

type T = { after(fn: () => unknown): void };
export async function outsideEngine(t: T, o: { workspace?: Partial<Workspace> } = {}) {
  const root = await tempDir(t, "follow-occurrence-");
  const store = testStore(Store, root);
  /** What the owner's file holds now; `gone`: sends find the conversation gone; `busy`: sends don't leave yet. */
  const source = { current: runAt(A) as OutsideRun | null, gone: false, busy: false };
  await store.mutate(s => { s.workspaces.push(workspace({ id: W, mainAgentId: MAIN, prs: [], outsideRun: runAt(A), ...o.workspace })); });
  const runtime: Runtime = { busy: false, reason: null, archived: false };
  const gateway: Gateway = { observe: async () => runtime, send: async () => undefined, label: async () => undefined, prepareRecovery: async () => ({ agentId: "r", contextPath: "/r.json" }), outsideRun: async () => source.current };
  const q = await testQueue(root, { deliver: async target => {
    if (source.busy) throw new DeliveryDeferred("The agent is busy.");
    if (source.gone) throw new ConversationGone(target.recipients[0]!, "The conversation is gone.");
    return target.recipients[0]!;
  } });
  t.after(async () => { q.queue.stop(); await q.queue.writer.flush().catch(() => undefined); await store.flush().catch(() => undefined); await rm(root, { recursive: true, force: true }); });
  const engine = new Engine(store, { observe: async () => new Map() } as never, gateway, q.queue.now);
  engine.attachQueue(q.queue);
  const w = async () => (await store.snapshot()).workspaces[0]!;
  /** Everything an answer could change: the records, the queue and what reached an agent. */
  const state = async () => JSON.stringify({ answers: (await w()).outsideAnswers ?? null, queue: q.queue.list(), delivered: q.delivered.map(d => [d.to, d.text]) });
  /** The request is refused and nothing at all changed. */
  const declined = async (work: () => Promise<unknown>, line: RegExp) => {
    await engine.idle();
    const before = await state();
    await assert.rejects(work(), line);
    await engine.idle();
    assert.equal(await state(), before, "a declined request changes no record, queue item or recipient");
  };
  return { engine, store, q, w, source, state, declined };
}
export const STALE_ANSWER = /Progress Q1 changed since you saw it, so Follow-up didn't record or send this answer\./;
export const OLD_ANSWER_SCREEN = /This screen is from an earlier Follow-up, so it didn't record or send your Progress Q1 answer\. Reload it to answer\./;
export const OLD_REMOVE_SCREEN = /This screen is from an earlier Follow-up, so .+ wasn't removed\. Reload it to remove it\./;
