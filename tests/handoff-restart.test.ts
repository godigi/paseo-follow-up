import test from "node:test";
import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fakeServer, hangingHost, type Registered } from "./support/hanging-host";
import { seed } from "./support/seed";
import { FIXTURE } from "./support/sample-input";

/**
 * Hand off main on the real worker after a restart: a promoted handoff whose briefing the queue doesn't hold is put
 * back on it (to be looked for in the successor's chat first), and the developer's queue controls can't cancel it.
 */
test("a restarted worker puts a promoted handoff's briefing back, and it can't be cancelled from the queue", { timeout: 120_000 }, async t => {
  const host = await hangingHost();
  t.after(() => host.close());
  await seed(host.directory);
  const path = join(host.directory, "state.json");
  const state = JSON.parse(await readFile(path, "utf8"));
  const at = new Date().toISOString();
  Object.assign(state.workspaces[0], { mainGeneration: 1, supersededLeads: [{ agentId: "old-lead", at, handoffId: "h1" }], handoff: {
    id: "h1", from: "old-lead", successor: FIXTURE.agentId, creationKey: "follow-up-handoff:h1",
    inputs: { provider: "claude", cwd: "/fixture", title: "Synthetic lead", modeId: "auto", model: "haiku", thinkingOptionId: null, envKeys: [] },
    state: "promoted", generation: 0, promotedGeneration: 1, reason: "Synthetic", briefing: "Synthetic briefing.", turnId: "turn-1", at, updatedAt: at,
  } });
  await writeFile(path, JSON.stringify(state));
  const { default: contribute } = await import("../index.server");
  const { server, handlers } = fakeServer();
  const stop = contribute(server as never) as unknown as () => Promise<void>;
  t.after(() => stop());
  const call = async (name: string, input: unknown) => { const h = handlers.get(name) as Registered; return await h.run(await h.input.parseAsync(input), { paseo: {} }); };
  await call("follow.get", { workspaceId: FIXTURE.workspaceId });
  await assert.rejects(async () => call("follow.queue-action", { itemId: `handoff:${FIXTURE.workspaceId}:h1`, action: "cancel" }), /briefing can't be cancelled/);
  const retried = await call("follow.queue-action", { itemId: `handoff:${FIXTURE.workspaceId}:h1`, action: "retry" }) as { item: { kind: string } };
  assert.equal(retried.item.kind, "handoff", "it is on the queue again");
});
