import test from "node:test";
import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { catchUpDeckRpc } from "../shared/contracts";
import { needKey, needsYou } from "../shared/attention";
import { briefSchema } from "../shared/brief";
import { stateSchema } from "../shared/model";
import { emptyInbox, newEntry, reduce } from "../shared/inbox";
import { fakeServer, hangingHost } from "./support/hanging-host";
import { seed } from "./support/seed";

test("the worker deck hides the Overseer's workspace and parked linked decisions while keeping contributor permissions and unrelated briefs", async t => {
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
  const parked = ["flag", "workspace"].flatMap(kind => [true, false].map(mainFirst => {
    const id = `acme-${kind}-${mainFirst ? "main" : "contributor"}-first`;
    const mainId = `${id}-main`, linkedId = `${id}-linked`, unrelatedId = `${id}-unrelated`;
    const workspace = { ...initial, id, mainAgentId: mainId, ...(kind === "workspace" ? {
      snooze: { at: now, until: parkedUntil, keys: needsYou(initial).map(needKey) },
    } : {}) };
    return { kind, mainFirst, workspace, mainId, linkedId, unrelatedId };
  }));
  const tracked = [initial, ...parked.map(p => p.workspace), { ...initial, id: overseerWorkspace, mainAgentId: "acme-absent-overseer" }];
  await writeFile(statePath, JSON.stringify({ ...state, workspaces: tracked }));
  await writeFile(join(host.directory, "overseer.json"), JSON.stringify({
    version: 1, workspaceId: overseerWorkspace, agentId: "acme-absent-overseer", startedAt: now, generation: 1,
  }));
  const inbox = emptyInbox();
  inbox.importedAt = inbox.primedAt = inbox.notifiedAt = now;
  const permission = (id: string) => reduce(newEntry(id), { type: "permission", requestId: "acme-permission", detail: "Read example export?" }, now);
  inbox.entries[contributor] = permission(contributor);
  for (const { kind, workspace, mainId, linkedId, unrelatedId } of parked) {
    const linked = briefSchema.parse({ id: linkedId, source: "agent", kind: "decision", at: now,
      workspaceId: workspace.id, ask: workspace.questions[0].title, questionIds: [workspace.questions[0].id],
      decisions: [{ id: workspace.questions[0].id, question: "Keep both exports?" }, { id: "D1", question: "Name the archive?" }] });
    if (kind === "flag") inbox.entries[mainId] = reduce(permission(mainId), { type: "snooze", until: parkedUntil }, now);
    else inbox.entries[mainId] = { ...permission(mainId), brief: linked };
    inbox.entries[linkedId] = { ...permission(linkedId), brief: linked };
    inbox.entries[unrelatedId] = { ...permission(unrelatedId), brief: briefSchema.parse({ id: unrelatedId, source: "agent", kind: "decision", at: now,
      workspaceId: workspace.id, ask: "Name the archive?" }) };
  }
  await writeFile(inboxPath, JSON.stringify(inbox));

  const { DaemonDirectory } = await import("../server/directory");
  const agent = (id: string, workspaceId: string, status: string) => ({
    agent: { id, workspaceId, status, title: id, labels: {}, parentAgentId: null, archivedAt: null, pendingPermissions: status === "idle" ? [{ id: "acme-permission" }] : [] },
  });
  const agents = [agent(contributor, initial.id, "idle"), agent(main, initial.id, "running"),
    ...parked.flatMap(({ kind, mainFirst, workspace, mainId, linkedId, unrelatedId }) => {
      const owner = agent(mainId, workspace.id, "idle");
      const contributors = [agent(linkedId, workspace.id, "idle"), agent(unrelatedId, workspace.id, "idle")];
      return mainFirst ? [owner, ...contributors] : [...contributors, owner];
    })];
  t.mock.method(DaemonDirectory.prototype, "read", async () => ({ agents, workspaces: tracked.map(w => ({ id: w.id, name: w.title })), projects: [] }));
  const { default: contribute } = await import("../index.server");
  const { server, handlers } = fakeServer();
  stop = contribute(server as never) as unknown as () => Promise<void>;
  const rpc = handlers.get("follow.catch-up-deck")!;
  const result = await rpc.run(await rpc.input.parseAsync({}), { paseo: {} });
  const { cards } = catchUpDeckRpc.output.parse(result);
  assert.deepEqual(cards.filter(c => c.kind === "question").map(c => [c.workspaceId, c.key]), [[initial.id, `ws:${initial.id}|${initial.questions[0].id}`]]);
  assert.deepEqual(cards.filter(c => c.kind === "permission").map(c => c.agentId).sort(),
    [contributor, ...parked.flatMap(p => [p.linkedId, p.unrelatedId, ...(p.kind === "workspace" ? [p.mainId] : [])])].sort());
  assert.deepEqual(cards.filter(c => c.kind === "brief").map(c => c.agentId).sort(), parked.map(p => p.unrelatedId).sort());
  assert.equal(cards.some(c => c.workspaceId === overseerWorkspace), false);
});
