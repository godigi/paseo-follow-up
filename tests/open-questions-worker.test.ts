import test from "node:test";
import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { catchUpDeckRpc } from "../shared/contracts";
import { needKey, needsYou } from "../shared/attention";
import { stateSchema } from "../shared/model";
import { emptyInbox, newEntry, reduce } from "../shared/inbox";
import { fakeServer, hangingHost } from "./support/hanging-host";
import { seed } from "./support/seed";

test("the worker deck hides the Overseer's workspace without its agent row and never deals its parked asks to contributors", async t => {
  const host = await hangingHost();
  let stop: (() => Promise<void>) | undefined;
  t.after(async () => { try { await stop?.(); } finally { await host.close(); } });
  await seed(host.directory);
  const statePath = join(host.directory, "state.json");
  const inboxPath = join(host.directory, "inbox.json");
  const state = stateSchema.parse(JSON.parse(await readFile(statePath, "utf8")));
  const initial = state.workspaces[0];
  const main = initial.mainAgentId!;
  const contributor = "acme-contributor";
  const overseerWorkspace = "acme-overseer-workspace";
  const now = new Date().toISOString();
  const parkedUntil = "next-event";
  const parkedMain = { ...initial, id: "acme-agent-later", mainAgentId: "acme-parked-main" };
  const parkedWorkspace = { ...initial, id: "acme-workspace-later", mainAgentId: "acme-other-main",
    snooze: { at: now, until: parkedUntil, keys: needsYou(initial).map(needKey) } };
  const tracked = [initial, parkedMain, parkedWorkspace, { ...initial, id: overseerWorkspace, mainAgentId: "acme-absent-overseer" }];
  await writeFile(statePath, JSON.stringify({ ...state, workspaces: tracked }));
  await writeFile(join(host.directory, "overseer.json"), JSON.stringify({
    version: 1, workspaceId: overseerWorkspace, agentId: "acme-absent-overseer", startedAt: now, generation: 1,
  }));
  const inbox = emptyInbox();
  inbox.importedAt = inbox.primedAt = inbox.notifiedAt = now;
  const permission = (id: string) => reduce(newEntry(id), { type: "permission", requestId: "acme-permission", detail: "Read example export?" }, now);
  for (const id of [contributor, "acme-flag-reviewer", "acme-workspace-reviewer"]) inbox.entries[id] = permission(id);
  inbox.entries["acme-parked-main"] = reduce(permission("acme-parked-main"), { type: "snooze", until: parkedUntil }, now);
  await writeFile(inboxPath, JSON.stringify(inbox));

  const { DaemonDirectory } = await import("../server/directory");
  const agent = (id: string, workspaceId: string, status: string) => ({
    agent: { id, workspaceId, status, title: id, labels: {}, parentAgentId: null, archivedAt: null, pendingPermissions: status === "idle" ? [{ id: "acme-permission" }] : [] },
  });
  const agents = [agent(contributor, initial.id, "idle"), agent(main, initial.id, "running"),
    agent("acme-flag-reviewer", parkedMain.id, "idle"), agent("acme-parked-main", parkedMain.id, "idle"),
    agent("acme-workspace-reviewer", parkedWorkspace.id, "idle"), agent("acme-other-main", parkedWorkspace.id, "running")];
  t.mock.method(DaemonDirectory.prototype, "read", async () => ({ agents, workspaces: tracked.map(w => ({ id: w.id, name: w.title })), projects: [] }));
  const { default: contribute } = await import("../index.server");
  const { server, handlers } = fakeServer();
  stop = contribute(server as never) as unknown as () => Promise<void>;
  const rpc = handlers.get("follow.catch-up-deck")!;
  const result = await rpc.run(await rpc.input.parseAsync({}), { paseo: {} });
  const { cards } = catchUpDeckRpc.output.parse(result);
  assert.deepEqual(cards.filter(c => c.kind === "question").map(c => [c.workspaceId, c.key]), [[initial.id, `ws:${initial.id}|${initial.questions[0].id}`]]);
  assert.deepEqual(cards.filter(c => c.kind === "permission").map(c => c.agentId).sort(), [contributor, "acme-flag-reviewer", "acme-workspace-reviewer"].sort());
  assert.equal(cards.some(c => c.workspaceId === overseerWorkspace), false);
});
