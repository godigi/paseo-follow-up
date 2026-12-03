import test from "node:test";
import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fakeServer, hanging, hangingHost, type Registered } from "./support/hanging-host";
import { seed } from "./support/seed";
import { FIXTURE } from "./support/sample-input";
import { until } from "./support/until";

/**
 * every-open-question-keeps-its-workspace-in-needs-you (tests/open-questions-needs-you.test.ts has the rest): the real
 * worker, contribute() from index.server.ts in a temp PASEO_HOME. The developer's Later from both rows that can own a
 * question goes through follow.control `asks`, records the actor and the covered occurrence until its time, and
 * survives Refresh and a restart; follow.inbox-act moves only the agent's flag. Server code is imported after
 * hangingHost() (it reads PASEO_HOME).
 */
test("the developer's Later on a question, through the real worker, survives Refresh and restart", { timeout: 90_000 }, async t => {
  const host = await hangingHost();
  t.after(() => host.close());
  await seed(host.directory);
  const { newEntry } = await import("../shared/inbox");
  const inboxFile = join(host.directory, "inbox.json");
  const inbox = JSON.parse(await readFile(inboxFile, "utf8"));
  const since = new Date().toISOString();
  inbox.entries[FIXTURE.agentId] = { ...newEntry(FIXTURE.agentId), brief: inbox.entries[FIXTURE.agentId].brief, needs: { reasons: [{ reason: "finished", at: since, detail: "Finished", dedupeKey: "finished" }], since } };
  await writeFile(inboxFile, JSON.stringify(inbox), { mode: 0o600 });
  const { default: contribute } = await import("../index.server");
  const start = () => {
    const { server, handlers } = fakeServer();
    const stop = contribute(server as never) as unknown as () => Promise<void>;
    const paseo = hanging();
    const call = async <T>(name: string, input: unknown) => { const h = handlers.get(name) as Registered; return await h.run(await h.input.parseAsync(input), { paseo }) as T; };
    return { call, stop };
  };
  type Got = { workspace: { updatedAt: string; askLater?: { key: string; by: string; until: string; owner?: string }[]; snooze?: unknown } };
  let worker = start();
  let running = true;
  t.after(async () => { if (running) await worker.stop(); });
  const get = async () => (await worker.call<Got>("follow.get", { workspaceId: FIXTURE.workspaceId })).workspace;
  const covered = async () => ((await get()).askLater ?? []).map(r => [r.key.split("@")[0], r.by, r.until, r.owner ?? null]);
  const { needsYou, activeNeeds, occurrencesOf } = await import("../shared/attention");
  const shown = async () => occurrencesOf(needsYou((await get()) as never).filter(i => i.kind === "question" && i.questionId === FIXTURE.questionId));
  const tomorrow = new Date(Date.now() + 86_400_000).toISOString();
  let clicks = 0;
  const asks = async (change: "later" | "back", owner: string, until = tomorrow) => worker.call<Got["workspace"]>("follow.control", { workspaceId: FIXTURE.workspaceId,
    asks: { change, owner, keys: await shown(), ...(change === "later" ? { until, at: new Date(Date.now() + ++clicks).toISOString() } : {}) } });

  // The workspace's own row (and the row added for its questions).
  const ownRow = `ws:${FIXTURE.workspaceId}`;
  await assert.rejects(asks("later", ownRow, "next-event"), /only be put off until a time/, "the worker refuses next event");
  const before = (await get()).updatedAt;
  const reply = await asks("later", ownRow);
  assert.ok(Date.parse(reply.updatedAt) > Date.parse(before), "the reply is newer than any copy read before it");
  const workspaceRow = [[`question:${FIXTURE.questionId}`, "developer", tomorrow, ownRow]];
  assert.deepEqual(await covered(), workspaceRow);
  assert.equal((await get()).snooze ?? null, null, "a row of questions alone sets no workspace snooze");
  // A restart with the workspace row's coverage left in place keeps it.
  await worker.stop(); running = false;
  worker = start(); running = true;
  await worker.call("follow.list", {});
  assert.deepEqual(await covered(), workspaceRow, "a restart keeps the workspace row's Later");
  await asks("back", ownRow);
  assert.deepEqual(await covered(), []);

  // The main agent's row: the questions through the one call, its flag through the inbox.
  const agentRow = `agent:${FIXTURE.agentId}`;
  await worker.call("follow.inbox-act", { action: "snooze", agentIds: [FIXTURE.agentId], until: tomorrow });
  assert.deepEqual(await covered(), [], "the agent row's own Later puts no question off");
  await asks("later", agentRow);
  const mine = [[`question:${FIXTURE.questionId}`, "developer", tomorrow, agentRow]];
  assert.deepEqual(await covered(), mine);
  await worker.call("follow.refresh", { workspaceId: FIXTURE.workspaceId });
  assert.deepEqual(await covered(), mine, "Refresh keeps it");

  await worker.stop(); running = false;
  worker = start(); running = true;
  await worker.call("follow.list", {});
  assert.deepEqual(await covered(), mine, "a restart keeps it");
  const w = (await worker.call<{ workspace: never }>("follow.get", { workspaceId: FIXTURE.workspaceId })).workspace;
  assert.ok(needsYou(w).some(i => i.kind === "question"));
  assert.ok(!activeNeeds(w).some(i => i.kind === "question"), "still in the developer's Later");
});
