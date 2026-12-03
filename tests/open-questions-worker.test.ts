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
 * question (the workspace's row: follow.control; the main agent's row: follow.inbox-act) records the actor and the
 * covered need, and survives Refresh and a restart. Server code is imported after hangingHost() (it reads PASEO_HOME).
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
  type Got = { workspace: { askLater?: { key: string; by: string; until: string; row?: string }[]; snooze?: unknown } };
  let worker = start();
  let running = true;
  t.after(async () => { if (running) await worker.stop(); });
  const get = async () => (await worker.call<Got>("follow.get", { workspaceId: FIXTURE.workspaceId })).workspace;
  const covered = async () => ((await get()).askLater ?? []).map(r => [r.key.split("|")[0], r.by, r.until, r.row ?? null]);
  const tomorrow = new Date(Date.now() + 86_400_000).toISOString();

  // The workspace's own row (and the row added for its questions).
  await worker.call("follow.control", { workspaceId: FIXTURE.workspaceId, snooze: { until: tomorrow }, snoozeKeys: [`question:${FIXTURE.questionId}`] });
  assert.deepEqual(await covered(), [[`question:${FIXTURE.questionId}`, "developer", tomorrow, null]]);
  assert.equal((await get()).snooze ?? null, null, "a row of questions alone sets no workspace snooze");
  // A restart with the workspace row's coverage left in place keeps it.
  await worker.stop(); running = false;
  worker = start(); running = true;
  await worker.call("follow.list", {});
  assert.deepEqual(await covered(), [[`question:${FIXTURE.questionId}`, "developer", tomorrow, null]], "a restart keeps the workspace row's Later");
  await worker.call("follow.control", { workspaceId: FIXTURE.workspaceId, snooze: null, snoozeKeys: [`question:${FIXTURE.questionId}`] });
  assert.deepEqual(await covered(), []);

  // The main agent's row.
  await worker.call("follow.inbox-act", { action: "snooze", agentIds: [FIXTURE.agentId], until: tomorrow, askKeys: { [FIXTURE.agentId]: [`question:${FIXTURE.questionId}`] } });
  const mine = [[`question:${FIXTURE.questionId}`, "developer", tomorrow, FIXTURE.agentId]];
  await until(async () => (await covered()).length === 1);
  assert.deepEqual(await covered(), mine);
  await worker.call("follow.refresh", { workspaceId: FIXTURE.workspaceId });
  assert.deepEqual(await covered(), mine, "Refresh keeps it");

  await worker.stop(); running = false;
  worker = start(); running = true;
  await worker.call("follow.list", {});
  assert.deepEqual(await covered(), mine, "a restart keeps it");
  const { needsYou, activeNeeds } = await import("../shared/attention");
  const w = (await worker.call<{ workspace: never }>("follow.get", { workspaceId: FIXTURE.workspaceId })).workspace;
  assert.ok(needsYou(w).some(i => i.kind === "question"));
  assert.ok(!activeNeeds(w).some(i => i.kind === "question"), "still in the developer's Later");
});
