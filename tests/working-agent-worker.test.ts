import test from "node:test";
import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fakeServer, hanging, hangingHost, type Registered } from "./support/hanging-host";
import { seed } from "./support/seed";
import { FIXTURE } from "./support/sample-input";
import { until } from "./support/until";

/**
 * a-working-agents-actions-wait on the real worker (contribute() from index.server.ts): Dismiss and the inbox's sign-off
 * during the main agent's turn leave the waiting Merge alone, and the agent's permission prompt reaches its workspace's
 * record from Paseo's event, without waiting for an observation.
 *
 * Everything server-side is imported after hangingHost(): index.server.ts and server/daemon.ts read PASEO_HOME at import.
 */
test("the worker keeps a waiting Merge through Dismiss and sign-off, and reads a permission prompt at once", { timeout: 60_000 }, async t => {
  const host = await hangingHost();
  t.after(() => host.close());
  await seed(host.directory);
  const { stateSchema } = await import("../shared/model");
  const { pr, snapshot } = await import("./fixtures");
  const state = JSON.parse(await readFile(join(host.directory, "state.json"), "utf8"));
  Object.assign(state.workspaces[0], { runtimeBusy: true, mainBusy: "turn", prs: [pr({ snapshot: snapshot({ reviewDecision: "APPROVED", graphiteMergeStatus: "READY_TO_MERGE" }) })] });
  await writeFile(join(host.directory, "state.json"), JSON.stringify(stateSchema.parse(state)));
  const { default: contribute } = await import("../index.server");
  const { server, handlers } = fakeServer();
  const hooks: ((event: unknown, context: { paseo: unknown }) => unknown)[] = [];
  (server as { on: unknown }).on = (name: string, hook: (typeof hooks)[number]) => { if (name === "agent.permission_requested") hooks.push(hook); return () => undefined; };
  const stop = contribute(server as never) as unknown as () => Promise<void>;
  t.after(() => stop());
  const paseo = hanging();
  const call = async (name: string, input: unknown) => { const h = handlers.get(name) as Registered; return h.run(await h.input.parseAsync(input), { paseo }); };
  const get = async () => (await call("follow.get", { workspaceId: FIXTURE.workspaceId }) as { workspace: { mainBusy?: string | null; dismissed?: unknown[] } }).workspace;
  assert.equal((await get()).mainBusy, "turn");
  await assert.rejects(call("follow.dismiss", { workspaceId: FIXTURE.workspaceId, key: "merge:example/app#1" }), /waits for the main agent's turn to end/);
  await call("follow.inbox-act", { action: "sign_off", agentIds: [FIXTURE.agentId] });
  assert.deepEqual((await get()).dismissed ?? [], [], "neither wrote anything about the waiting Merge");
  // Paseo calls every hook; some of them wait on this host's Paseo, which never answers, so none is awaited.
  const event = { agent: { id: FIXTURE.agentId, workspaceId: FIXTURE.workspaceId, parentAgentId: null, provider: "claude" }, request: { id: "r1", name: "Bash", title: "Run the migration" } };
  for (const hook of hooks) void Promise.resolve(hook(event, { paseo })).catch(() => undefined);
  await until(async () => (await get()).mainBusy === "permission", "the prompt on the workspace record");
  await call("follow.dismiss", { workspaceId: FIXTURE.workspaceId, key: "merge:example/app#1" });
  assert.equal((await get()).dismissed?.length, 1, "on a prompt the Merge shows, so it can be removed");
});
