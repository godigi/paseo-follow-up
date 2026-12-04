// an-outside-answer-names-the-ask-it-saw and a-remove-names-what-it-saw (AGENTS.md invariant 209): the engine and the
// wire. An outside run's id comes round again ("Progress Q1", asked at 10:03 and again at 11:30), so every answer names
// the ask and, once answered, the record on screen; a Remove of an outside ask, a failed answer or an undelivered
// message names the occurrence shown. A request that names none, or another, changes nothing. Fictional data only.
import test from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import * as contracts from "../shared/contracts";
import { needsYou, seenOf } from "../shared/attention";
import { listEntry } from "../shared/list";
import { dismissItem } from "../server/dismiss";
import { DEVELOPER } from "../shared/actor";
import type { Workspace } from "../shared/model";
import { outsideQuestions } from "../shared/outside-run";
import { at, MAIN, NOW, ops, answered, ready, W } from "./support/open-asks";
import { A, askToken, B, deliveryToken, OLD_REMOVE_SCREEN, outsideEngine, QID, record, runAt, STALE_ANSWER } from "./support/open-asks-outside";
import { OLD_INPUTS, OLD_RPC_NAMES } from "./fixtures/contracts-2.6.0";

for (const action of ["send", "copy", "chat"] as const) {
  test(`${action} naming the earlier ask is declined once it was asked again; naming the new one records on it`, async t => {
    const f = await outsideEngine(t);
    f.source.current = runAt(B);
    await f.declined(() => f.engine.answerOutside(W, QID, { action, choice: "B", ask: askToken(A) }), STALE_ANSWER);
    await f.engine.answerOutside(W, QID, { action, choice: "B", ask: askToken(B) });
    await f.engine.idle();
    assert.deepEqual((await f.w()).outsideAnswers?.map(a => [a.askedAt, a.answer.choice]), [[B, "B"]]);
    assert.deepEqual(f.q.delivered.map(d => d.text), action === "send" ? ["Q1 B"] : []);
  });
}

test("Send on a copied record names that record, and sends the record's own pick", async t => {
  const f = await outsideEngine(t);
  await f.engine.answerOutside(W, QID, { action: "copy", choice: "A", ask: askToken(A) });
  const copied = deliveryToken(await f.w());
  // The record is replaced under the screen: the run drops out for a read, then the answer is put in chat elsewhere.
  f.q.timers.now += 60_000;
  await f.store.mutate(s => { s.workspaces[0]!.outsideAnswers = undefined; });
  await f.engine.answerOutside(W, QID, { action: "chat", choice: "B", ask: askToken(A) });
  const inChat = deliveryToken(await f.w());
  assert.notEqual(inChat, copied);
  await f.declined(() => f.engine.answerOutside(W, QID, { action: "send", choice: "A", ask: askToken(A), delivery: copied }), STALE_ANSWER);
  await f.declined(() => f.engine.answerOutside(W, QID, { action: "send", choice: "A", ask: askToken(A) }), STALE_ANSWER);
  await f.engine.answerOutside(W, QID, { action: "send", choice: "A", words: "something else", ask: askToken(A), delivery: inChat });
  await f.engine.idle();
  assert.deepEqual(f.q.delivered.map(d => d.text), ["Q1 B"], "the record's pick and words, never the request's");
});

test("a first answer names no record: one that names a record that is gone is declined", async t => {
  const f = await outsideEngine(t);
  const gone = `${QID}|v2|copied|${at(1)}|${at(1)}||${A}`;
  for (const action of ["send", "copy", "chat", "resend"] as const)
    await f.declined(() => f.engine.answerOutside(W, QID, { action, choice: "A", ask: askToken(A), delivery: gone }), STALE_ANSWER);
});

test("Retry names the failed delivery shown: one retried elsewhere and failed again declines it", async t => {
  const f = await outsideEngine(t);
  f.source.gone = true;
  await f.engine.answerOutside(W, QID, { action: "send", choice: "A", ask: askToken(A) });
  await f.engine.idle();
  assert.equal((await f.w()).outsideAnswers?.[0]?.answer.delivery.state, "failed");
  const first = deliveryToken(await f.w());
  f.q.timers.now += 60_000;
  await f.engine.answerOutside(W, QID, { action: "resend", ask: askToken(A), delivery: first });
  await f.engine.idle();
  const second = deliveryToken(await f.w());
  assert.notEqual(second, first, "failed again: another occurrence");
  await f.declined(() => f.engine.answerOutside(W, QID, { action: "resend", ask: askToken(A), delivery: first }), STALE_ANSWER);
  await f.declined(() => f.engine.answerOutside(W, QID, { action: "resend", ask: askToken(A) }), STALE_ANSWER);
  f.source.gone = false;
  await f.engine.answerOutside(W, QID, { action: "resend", ask: askToken(A), delivery: second });
  await f.engine.idle();
  assert.deepEqual(f.q.delivered.map(d => d.text), ["Q1 A"]);
});

for (const state of ["queued", "retrying"] as const) {
  test(`Try now on a ${state} answer goes with its token, where Needs you has no item for it`, async t => {
    const f = await outsideEngine(t);
    f.source.busy = true;
    await f.engine.answerOutside(W, QID, { action: "send", choice: "A", ask: askToken(A) });
    await f.engine.idle();
    assert.equal((await f.w()).outsideAnswers?.[0]?.answer.delivery.state, "queued");
    await f.store.mutate(s => { Object.assign(s.workspaces[0]!.outsideAnswers![0]!.answer.delivery, { state, nextAt: at(600) }); });
    assert.deepEqual(needsYou(await f.w(), f.q.queue.now()), []);
    await f.declined(() => f.engine.answerOutside(W, QID, { action: "resend", ask: askToken(A) }), STALE_ANSWER);
    f.source.busy = false;
    await f.engine.answerOutside(W, QID, { action: "resend", ask: askToken(A), delivery: deliveryToken(await f.w()) });
    await f.engine.idle();
    assert.deepEqual(f.q.delivered.map(d => d.text), ["Q1 A"]);
  });
}

test("Send again on an answer the owner still shows open goes with its token", async t => {
  const f = await outsideEngine(t);
  await f.engine.answerOutside(W, QID, { action: "send", choice: "A", ask: askToken(A) });
  await f.engine.idle();
  f.q.timers.now += 1_000;
  f.engine.outsideTurnStarted(MAIN);
  await f.engine.outsideTurnEnded(MAIN);
  assert.deepEqual(needsYou(await f.w(), f.q.queue.now()).map(i => i.kind), ["answer"], "it came back");
  await f.declined(() => f.engine.answerOutside(W, QID, { action: "resend", ask: askToken(A) }), STALE_ANSWER);
  await f.engine.answerOutside(W, QID, { action: "resend", ask: askToken(A), delivery: deliveryToken(await f.w()) });
  await f.engine.idle();
  assert.equal(f.q.delivered.length, 2);
});

test("Follow-up's own resend is unchanged: with no token it goes", async t => {
  const f = await outsideEngine(t, { workspace: { questions: [answered("Q3", "failed")], outsideRun: undefined } });
  f.source.current = null;
  await f.engine.answer(W, "Q3", "A", undefined, "resend");
  await f.engine.idle();
  assert.equal(f.q.delivered.length, 1);
});

// ---------- Remove ----------

const failedOwn = (when: number) => ops({ questions: [answered("Q3", "failed", when)] });
const outsideOpen = (askedAt: string) => ops({ questions: [], outsideRun: runAt(askedAt) });
const outsideFailed = (when: string) => ops({ questions: [], outsideRun: runAt(A), outsideAnswers: [record(A, "failed", when)] });
const undelivered = (when: string) => ops({ questions: [], undelivered: [{ id: "msg:1", agentId: MAIN, agentTitle: null, state: "failed", reason: "The agent is gone.", since: at(1), at: when }] });
const REMOVALS: [string, string, () => Workspace, () => Workspace][] = [
  ["an outside question", `question:${QID}`, () => outsideOpen(A), () => outsideOpen(B)],
  ["Follow-up's own failed answer", "answer:Q3", () => failedOwn(63), () => failedOwn(80)],
  ["an outside failed answer", `answer:${QID}`, () => outsideFailed(at(63)), () => outsideFailed(at(80))],
  ["an undelivered message", "message:msg:1", () => undelivered(at(2)), () => undelivered(at(80))],
];

for (const [what, key, shown, replaced] of REMOVALS) {
  test(`Remove of ${what}: the token read from the list copy removes the full one, never its replacement, never without it`, () => {
    const list = listEntry(shown()) as unknown as Workspace;
    const seen = seenOf(needsYou(list, NOW).find(i => i.key === key)!);
    const input = contracts.dismissRpc.input.parse({ workspaceId: W, key, seen });
    assert.ok(input.seen, "the list copy names the occurrence");
    const w = structuredClone(shown());
    dismissItem(w, key, DEVELOPER, NOW, input.seen);
    assert.equal(needsYou(w, NOW).some(i => i.key === key), false, "removed");
    const later = structuredClone(replaced());
    assert.throws(() => dismissItem(later, key, DEVELOPER, NOW, input.seen), /changed since you saw it, so nothing was removed/);
    const bare = structuredClone(shown());
    assert.throws(() => dismissItem(bare, key, DEVELOPER, NOW), OLD_REMOVE_SCREEN);
    assert.deepEqual([later, bare], [replaced(), shown()], "a declined Remove writes nothing");
  });
}

test("Remove of anything else still needs no token", () => {
  const w = ops({ questions: [], prs: [ready()] });
  const item = needsYou(w, NOW).find(i => i.kind === "merge")!;
  dismissItem(w, item.key, DEVELOPER, NOW);
  assert.equal(needsYou(w, NOW).some(i => i.key === item.key), false);
});

test("the dismiss-question path declines an outside ask's Remove with no token", async t => {
  const f = await outsideEngine(t);
  await assert.rejects(f.engine.dismiss(W, QID, false), OLD_REMOVE_SCREEN);
  assert.equal((await f.w()).dismissed, undefined);
  await f.engine.dismiss(W, QID, false, DEVELOPER, askToken(A));
  assert.equal((await f.w()).dismissed?.length, 1);
  assert.equal(outsideQuestions(await f.w()).length, 1);
});

// ---------- the wire ----------

const outsideContract = () => (contracts as unknown as Record<string, { name: string; input: { safeParse(v: unknown): { success: boolean } } } | undefined>).answerOutsideRpc;

test("an outside answer travels on an RPC 2.6.0 doesn't register, with a strict input that needs the ask", () => {
  const rpc = outsideContract();
  assert.equal(rpc?.name, "follow.answer-outside");
  // Paseo's plugin host answers an unregistered method "Unknown RPC method: <name>", so an old worker records and sends nothing.
  assert.equal(OLD_RPC_NAMES.includes(rpc!.name), false);
  const good = { workspaceId: W, questionId: QID, action: "send", choice: "A", ask: askToken(A) };
  assert.equal(rpc!.input.safeParse(good).success, true);
  assert.equal(rpc!.input.safeParse({ ...good, choice: undefined, delivery: "d" }).success, true);
  assert.equal(rpc!.input.safeParse({ ...good, ask: undefined }).success, false, "the ask is required");
  assert.equal(rpc!.input.safeParse({ ...good, questionId: "Q1" }).success, false, "outside asks only");
  assert.equal(rpc!.input.safeParse({ ...good, seen: "x" }).success, false, "strict");
  // Why a new RPC: 2.6.0's answer-question strips what it doesn't know and would send.
  assert.equal(OLD_INPUTS["follow.answer-question"].safeParse(good).success, true);
});

test("a new Remove or Retry that names what it saw fails 2.6.0's strict inputs, so a rollback changes nothing", () => {
  assert.equal(OLD_INPUTS["follow.dismiss"].safeParse({ workspaceId: W, key: "answer:Q3", seen: "x" }).success, false);
  assert.equal(OLD_INPUTS["follow.dismiss-question"].safeParse({ workspaceId: W, questionId: QID, seen: "x" }).success, false);
  assert.equal(OLD_INPUTS["follow.queue-action"].safeParse({ itemId: "msg:1", action: "retry", seen: "x" }).success, false);
});

test("no client file can send an outside id through follow.answer-question", () => {
  const client = new URL("../client/", import.meta.url);
  const users = readdirSync(client).filter(f => /\.tsx?$/.test(f) && readFileSync(new URL(f, client), "utf8").includes("answerQuestionRpc"));
  // questions.tsx holds the one helper that picks the RPC by the id; brief.tsx answers only a brief's own decisions,
  // whose question ids needs_you creates itself (Follow-up's own, "Qn").
  assert.deepEqual(users.sort(), ["brief.tsx", "questions.tsx"]);
  const questions = readFileSync(new URL("questions.tsx", client), "utf8");
  assert.equal(questions.match(/useRpc\(answerQuestionRpc\)/g)?.length, 1, "one caller, inside the helper");
  assert.match(questions, /isOutsideId\(q\.id\)/);
});
