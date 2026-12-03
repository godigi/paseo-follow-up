// every-open-question-keeps-its-workspace-in-needs-you: the combination that needed both causes at once. The main agent
// is idle and flagged, with an open brief linking four of its seven open questions; since the flag rose it was sent
// answers to other, closed questions, one the developer's and others an agent's; and another root agent whose turn
// ended still counts as running, because it has live background work. The answers cleared the main agent's flag, and the
// "running" agent then covered the workspace. Rows come from the real inbox and Paseo's agent shape. Fictional data.
import { tempDir, testStore } from "./support/store-temp-dir";
import test from "node:test";
import assert from "node:assert/strict";
import { needsYou } from "../shared/attention";
import { buildHome, homeCounts } from "../shared/home";
import { deckCards } from "../shared/catch-up";
import { withSettledBrief } from "../shared/optimistic-answers";
import { questionSchema, type Question } from "../shared/questions";
import { briefSchema } from "../shared/brief";
import { newEntry } from "../shared/inbox";
import { Inbox } from "../server/inbox";
import { daemonDirectory } from "../server/inbox-directory";
import { clock, workspace } from "./fixtures";

const at = (min: number) => new Date(clock + min * 60_000).toISOString();
const NOW = clock + 200 * 60_000;
const W = "acme-imports", MAIN = "main-agent", HELPER = "helper-agent";
const question = (id: string, patch: Record<string, unknown> = {}): Question => questionSchema.parse({
  id, title: `Decide ${id} for the import`, question: `Which way for ${id}?`, askedBy: MAIN, askedAt: at(Number(id.slice(1))),
  mode: "work-around", recommended: "A", options: [{ letter: "A", label: "Now" }, { letter: "B", label: "After the freeze" }], ...patch,
});
const answered = (id: string, by: "developer" | "agent", when: number) => question(id, {
  answer: { choice: "A", at: at(when), by, ...(by === "agent" ? { agentId: "relay-agent" } : {}), delivery: { state: "sent", to: MAIN, messageId: `m-${id}`, at: at(when), reason: null } },
});
const LINKED = ["Q1", "Q2", "Q3", "Q4"], UNLINKED = ["Q5", "Q6", "Q7"], ALL = [...LINKED, ...UNLINKED];
const closed = [answered("Q8", "developer", 130), answered("Q9", "agent", 140), answered("Q10", "agent", 150)];
const imports = (answers: Question[] = closed) => workspace({ id: W, title: "acme imports", mainAgentId: MAIN, contributorAgentIds: [HELPER], prs: [], questions: [...ALL.map(id => question(id)), ...answers] });
const ASK = "Four calls on the import before the freeze";

test("idle flagged main, answers sent since, and an agent with only background work: all seven questions stay in Needs you", async t => {
  const agent = (id: string, patch: object = {}) => ({ agent: { id, workspaceId: W, title: id, status: "idle", activeTurn: null, archivedAt: null, updatedAt: at(160), createdAt: at(0), labels: {}, pendingPermissions: [], ...patch } });
  const paseo = { read: async () => ({ agents: [agent(MAIN), agent(HELPER, { backgroundWork: { count: 1 } })], workspaces: [{ id: W, name: "acme imports" }] }) };
  const dir = await tempDir(t, "asks-background-");
  const inbox = testStore(Inbox, dir, { enabled: async () => ({ enable_inbox: true, enable_inbox_pr_closed: true }), directory: daemonDirectory(paseo as never), sources: { ledger: async () => [], defer: async () => false, session: async () => false, schedule: async () => false }, guard: async () => null, graceMs: 5, now: () => NOW });
  const brief = briefSchema.parse({ id: "brief:t1", turnId: "t1", source: "agent", kind: "decision", ask: ASK, sourceLine: null, at: at(110), questionIds: LINKED });
  await inbox.store.mutate(s => {
    s.importedAt = at(0); s.lastSeen = at(1); s.primedAt = at(0); s.notifiedAt = at(0);
    s.entries[MAIN] = { ...newEntry(MAIN), brief, needs: { reasons: [{ reason: "finished", at: at(100), detail: ASK, dedupeKey: "finished" }], since: at(100) } };
  });
  const { rows } = await inbox.list();
  const main = rows.find(r => r.agentId === MAIN)!, helper = rows.find(r => r.agentId === HELPER)!;
  assert.deepEqual([main.status, helper.status, helper.backgroundWork], ["idle", "running", 1], "idle with background work reads running");
  assert.ok(main.needs && main.brief?.state === "open");

  const w = imports();
  const model = buildHome({ rows, tracked: [w], paseo: [], now: NOW });
  const needs = model.groups.find(g => g.id === "needs")!.items;
  assert.equal(homeCounts(model).needs, 1);
  assert.deepEqual(needs.map(s => s.key), [`agent:${MAIN}`], "one owning row");
  assert.deepEqual([...needs[0]!.owns!].sort(), ALL.map(id => `question:${id}`).sort());
  assert.equal(needs[0]!.line, ASK, "the brief's own wording stays on the main row");
  assert.deepEqual(model.groups.find(g => g.id === "running")!.items.map(s => [s.key, s.owns]), [[`agent:${HELPER}`, []]]);
  const cards = deckCards({ model, rows, items: () => needsYou(w, NOW) });
  assert.deepEqual(cards.map(c => c.key.replace(/@[0-9a-f]{16}$/, "")).sort(), ALL.map(id => `ws:${W}|${id}`).sort(), "every question has its card, and nothing else does");
  assert.ok(cards.every(c => c.s.key === `agent:${MAIN}`));

  // Either kind of answer alone cleared the flag and its Later; neither does while linked questions are open.
  for (const only of [[closed[0]!], [closed[1]!, closed[2]!]]) {
    const snoozed = { ...main, snooze: { until: at(900), at: at(120) } };
    assert.equal(withSettledBrief(snoozed, imports(only)), snoozed);
  }
});
