import test from "node:test";
import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fakeServer, hanging, hangingHost, type Registered } from "./support/hanging-host";
import { seed } from "./support/seed";
import { FIXTURE } from "./support/sample-input";

/**
 * a-working-agent-asks-only-what-it-cant-move, on the real worker (contribute() from index.server.ts): the main agent's
 * permission prompt reaches its workspace's record from Paseo's event, without waiting for an observation.
 *
 * Everything server-side is imported after hangingHost(): index.server.ts and server/daemon.ts read PASEO_HOME at import.
 */
test("the worker reads a main agent's permission prompt on its workspace at once", { timeout: 60_000 }, async t => {
  const host = await hangingHost();
  t.after(() => host.close());
  await seed(host.directory);
  const { stateSchema } = await import("../shared/model");
  const state = JSON.parse(await readFile(join(host.directory, "state.json"), "utf8"));
  Object.assign(state.workspaces[0], { runtimeBusy: true, mainBusy: "turn" });
  await writeFile(join(host.directory, "state.json"), JSON.stringify(stateSchema.parse(state)));
  const { default: contribute } = await import("../index.server");
  const { server, handlers } = fakeServer();
  const hooks: ((event: unknown, context: { paseo: unknown }) => unknown)[] = [];
  (server as { on: unknown }).on = (name: string, hook: (typeof hooks)[number]) => { if (name === "agent.permission_requested") hooks.push(hook); return () => undefined; };
  const stop = contribute(server as never) as unknown as () => Promise<void>;
  t.after(() => stop());
  const paseo = hanging();
  const get = async () => { const h = handlers.get("follow.get") as Registered; return (await h.run(await h.input.parseAsync({ workspaceId: FIXTURE.workspaceId }), { paseo }) as { workspace: { mainBusy?: string | null } }).workspace; };
  assert.equal((await get()).mainBusy, "turn");
  // Paseo calls every hook; some of them wait on this host's Paseo, which never answers, so none is awaited.
  const event = { agent: { id: FIXTURE.agentId, workspaceId: FIXTURE.workspaceId, parentAgentId: null, provider: "claude" }, request: { id: "r1", name: "Bash", title: "Run the migration" } };
  for (const hook of hooks) void Promise.resolve(hook(event, { paseo })).catch(() => undefined);
  const until = Date.now() + 5_000;
  while ((await get()).mainBusy !== "permission" && Date.now() < until) await new Promise(r => setTimeout(r, 25));
  assert.equal((await get()).mainBusy, "permission");
});
