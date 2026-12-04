// every-open-question-keeps-its-workspace-in-needs-you (tests/open-questions-needs-you.test.ts has the rest): the real
// worker, contribute() from index.server.ts in a temp PASEO_HOME, started on state an earlier version saved. Questions
// parked by an old row snooze show again; what else it parked stays put off; removals saved by 2.6.0 stay removed; and
// a stale Remove or Retry is declined, before and after a restart. Server code is imported after hangingHost() (it
// reads PASEO_HOME). Fictional data only.
import test from "node:test";
import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fakeServer, hanging, hangingHost, type Registered } from "./support/hanging-host";
import { seed } from "./support/seed";
import { FIXTURE } from "./support/sample-input";
import { workspace } from "./fixtures";

test("saved snoozes and removals through a real worker restart", { timeout: 90_000 }, async t => {
  const host = await hangingHost();
  t.after(() => host.close());
  await seed(host.directory);
  const { stateSchema } = await import("../shared/model");
  const { activeNeeds, laterNeeds, needKey, needsYou, seenOf } = await import("../shared/attention");
  const { buildHome, homeCounts } = await import("../shared/home");
  const file = join(host.directory, "state.json");
  const state = stateSchema.parse(JSON.parse(await readFile(file, "utf8")));
  const now = Date.now(), iso = (ms: number) => new Date(now + ms).toISOString();
  const mixed = state.workspaces[0]!;
  const [open] = mixed.questions;
  const failed = (id: string) => ({ ...open!, id, askedAt: iso(-3_600_000), answer: { choice: "A", at: iso(-1_800_000), by: "developer" as const, delivery: { state: "failed" as const, to: FIXTURE.agentId, messageId: `m-${id}`, at: iso(-1_800_000), reason: "The agent is gone." } } });
  mixed.hold = "Paused after 3 failed sends";
  mixed.questions.push(failed("Q2"), failed("Q3"));
  // 2.6.0's dismissal of Q3's failure, then a row snooze over everything left, as a developer's or an agent's click saved
  // it: no record of which.
  const q3 = mixed.questions[2]!.answer!;
  mixed.dismissed = [{ key: "answer:Q3", print: `Q3|failed|${q3.at}|A|`, title: "Your Q3 answer: Failed", at: iso(-60_000), by: "developer" }];
  mixed.snooze = { until: "next-event", at: iso(-30_000), keys: needsYou(mixed, now).map(needKey) };
  const asked = workspace({ id: "workspace-two", mainAgentId: "second-agent", questions: [{ ...open!, askedBy: "second-agent" }] as never, updatedAt: iso(0) });
  asked.snooze = { until: iso(7 * 86_400_000), at: iso(-30_000), keys: needsYou(asked, now).map(needKey) };
  state.workspaces.push(asked);
  await writeFile(file, JSON.stringify(stateSchema.parse(state)), { mode: 0o600 });

  const { default: contribute } = await import("../index.server");
  const start = () => {
    const { server, handlers } = fakeServer();
    const stop = contribute(server as never) as unknown as () => Promise<void>;
    const paseo = hanging();
    const call = async <T>(name: string, input: unknown) => { const h = handlers.get(name) as Registered; return await h.run(await h.input.parseAsync(input), { paseo }) as T; };
    return { call, stop };
  };
  let worker = start();
  let running = true;
  t.after(async () => { if (running) await worker.stop(); });
  const restart = async () => { await worker.stop(); running = false; worker = start(); running = true; };
  type Got = { workspace: Parameters<typeof needsYou>[0] };
  const get = async (workspaceId: string) => (await worker.call<Got>("follow.get", { workspaceId })).workspace;
  const reads = async () => {
    const a = await get(FIXTURE.workspaceId), b = await get("workspace-two");
    const keys = (w: typeof a) => activeNeeds(w).map(i => i.key).sort();
    return { a, b, mixed: keys(a), parked: laterNeeds(a, needsYou(a), Date.now()).map(i => i.key), only: keys(b), needs: homeCounts(buildHome({ rows: [], tracked: [a, b], paseo: [], now: Date.now() })).needs };
  };
  const saved = { mixed: ["answer:Q2", `question:${FIXTURE.questionId}`], parked: ["hold"], only: [`question:${FIXTURE.questionId}`], needs: 2 };
  const seen = (r: Awaited<ReturnType<typeof reads>>) => ({ mixed: r.mixed, parked: r.parked, only: r.only, needs: r.needs });

  assert.deepEqual(seen(await reads()), saved, "the parked asks are back; the hold stays parked; 2.6.0's removal holds");
  await restart();
  assert.deepEqual(seen(await reads()), saved);

  // A Later through the worker: the hold moves, no ask does; a workspace of asks alone gets no snooze.
  const before = (await get("workspace-two")).snooze;
  await worker.call("follow.control", { workspaceId: FIXTURE.workspaceId, snooze: { until: "1h" } });
  await worker.call("follow.control", { workspaceId: "workspace-two", snooze: { until: "1h" } });
  assert.deepEqual((await get("workspace-two")).snooze, before, "nothing moved, so nothing changed");
  assert.deepEqual(seen(await reads()), saved);

  // A stale Remove or Retry of the failed answer is declined; the one that names what is there goes through and holds.
  const item = needsYou(await get(FIXTURE.workspaceId)).find(i => i.key === "answer:Q2")!;
  const stale = `${seenOf(item)!}-earlier`;
  await assert.rejects(worker.call("follow.dismiss", { workspaceId: FIXTURE.workspaceId, key: item.key, seen: stale }), /changed since you saw it, so nothing was removed/);
  await assert.rejects(worker.call("follow.answer-question", { workspaceId: FIXTURE.workspaceId, questionId: "Q2", choice: "A", action: "resend", seen: stale }), /changed since you saw it, so nothing was sent/);
  assert.deepEqual(seen(await reads()), saved);
  await worker.call("follow.dismiss", { workspaceId: FIXTURE.workspaceId, key: item.key, seen: seenOf(item) });
  await restart();
  assert.deepEqual((await reads()).mixed, [`question:${FIXTURE.questionId}`], "the removed failure stays removed after a restart");
});
