import test from "node:test";
import assert from "node:assert/strict";
import { chmod, mkdir, readFile, utimes, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { dirname, join } from "node:path";
import { rm, tempDir, testStore } from "./support/store-temp-dir";
import { testQueue } from "./support/queue";
import { FakeTimers } from "./support/fake-timers";
import { until } from "./support/until";
import { clock, pr, workspace } from "./fixtures";
import { Store } from "../server/store";
import { MainHandoff, handoffItemId, type HandoffFacts, type HandoffHost, type SessionOpening, type SuccessorOptions } from "../server/handoff";
import { agentRecordPath } from "../server/recovery-config";
import { checkMainClaim, applyDiscovery, setMainAgent } from "../server/discovery";
import { controlWorkspace } from "../server/agent-actions";
import { askQuestion } from "../server/questions";
import { ConversationGone } from "../server/delivery";
import { HANDOFF_FILE, HANDOFF_HOLD, HANDOFF_QUIET_MS, neverPicked, type HandoffAgent } from "../shared/handoff";
import { messageSender } from "../shared/message-sender";
import { Inbox } from "../server/inbox";
import { PaseoGateway, type Agent, type Daemon, type withDaemon } from "../server/daemon";
import { HistoryCache } from "../server/history-cache";
import { SessionGuard } from "../server/session-guard";
import { listEntry } from "../shared/list";
import { newEntry } from "../shared/inbox";
import { briefSchema } from "../shared/brief";
import { WaitJobs } from "../server/wait-jobs";
import { supersede, handoffMessage, workspaceBlockers } from "../shared/handoff";
import { handoffTools } from "../server/handoff-tools";
import { overseerAgent } from "../server/handoff-files";
import { CheckWatches } from "../server/check-watches";
import { ContextRequests } from "../server/context-requests";
import { RoleMoved } from "../server/delivery";
import { compactionOwed, onBeforeSend } from "../server/daemon";
import { OutsideRuns } from "../server/outside-runs";
import { findRoot, progressFolder, progressState } from "../server/outside-runs/progress";
import { envelopeParts } from "../shared/queue";
import type { State, Workspace } from "../shared/model";

/**
 * Hand off main (docs/hand-off-main.md; invariant `a-handoff-never-gains-and-never-moves-what-is-in-flight`). The first
 * version moves nothing: anything in flight refuses it, and anything it can't read refuses it. The successor is a copy
 * of the caller (saved settings and launch environment), checked again after Paseo created it and again before the role
 * moves, which happens only after the caller's turn ended and it stayed idle.
 */

const SECRET = "synthetic-value-never-written";
const ENV = { SYNTHETIC_ROUTE: SECRET, ENABLE_CLAUDEAI_MCP_SERVERS: "false" };
const ENV_KEYS = ["ENABLE_CLAUDEAI_MCP_SERVERS", "SYNTHETIC_ROUTE"];
const CONFIG = { enable_main_handoff: true, workspaces: ["workspace"], profiles: ["claude:auto", "claude:bypassPermissions"], env_keys: ENV_KEYS };
/** `unseen`: Follow-up's session_open hook saw nothing of the successor. */
type Patch = { record?: Record<string, unknown>; agent?: Partial<HandoffAgent>; env?: Record<string, string>; unseen?: boolean };
/** A session as the session_open hook gets it; a created one by default. */
const opening = (agentId: string, env: Record<string, string>, o: Partial<SessionOpening> = {}): SessionOpening => ({ agentId, provider: "claude", workspaceId: "workspace", reason: "create", env, ...o });

class Host implements HandoffHost {
  agentsById = new Map<string, HandoffAgent>();
  created: SuccessorOptions[] = [];
  scheduleRows: unknown = [];
  children = new Map<string, { status: string }[]>();
  info: { version?: unknown; features?: unknown } = { version: "0.18.2", features: { creationLifecycle: true, nonAgentMessageQueue: true, agentBackgroundWork: true } };
  held = false;
  /** What a create hook of another plugin changes on the successor. */
  createHook: ((options: SuccessorOptions) => Patch) | null = null;
  createError: "before" | "after" | null = null;
  attest: (agentId: string, env: Record<string, string>) => Promise<void> | void = () => {};
  arrived: HandoffHost["arrived"] = async () => false;
  constructor(readonly home: string, readonly cwd: string) {}
  async record(id: string, record: Record<string, unknown> | string | null) {
    const path = agentRecordPath(this.home, { id, cwd: this.cwd });
    if (record === null) return rm(path, { force: true });
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, typeof record === "string" ? record : JSON.stringify(record));
  }
  async add(id: string, patch: Patch = {}, o: { running?: boolean; env?: Record<string, string>; modeId?: string; model?: string; title?: string } = {}) {
    const env = o.env ?? ENV, modeId = o.modeId ?? "auto", model = o.model ?? "haiku", title = o.title ?? "Release lead";
    const agent: HandoffAgent = { id, provider: "claude", cwd: this.cwd, workspaceId: "workspace", title, labels: {}, model, currentModeId: modeId, thinkingOptionId: null, status: o.running ? "running" : "idle", pendingPermissions: [], activeTurn: o.running ? { turnId: "turn-1" } : null, lastUserMessageAt: null, ...patch.agent };
    this.agentsById.set(id, agent);
    await this.record(id, { id, provider: "claude", cwd: this.cwd, workspaceId: "workspace", createdAt: new Date(clock).toISOString(), updatedAt: new Date(clock).toISOString(), title, labels: {}, metadata: {}, lastStatus: "idle", lastModeId: modeId, config: { modeId, model }, launchEnv: env, runtimeInfo: { provider: "claude", sessionId: null, modeId }, controls: [], ...patch.record });
  }
  serverInfo = async () => this.info;
  agent = async (id: string) => { const a = this.agentsById.get(id); return a ? structuredClone(a) : null; };
  agents = async () => [...this.agentsById.values()].filter(a => !a.archivedAt);
  subagents = async (id: string) => this.children.get(id) ?? [];
  schedules = async () => this.scheduleRows === "error" ? { schedules: [], error: "boom" } : { schedules: this.scheduleRows, error: null };
  paused = async () => this.held;
  create = async (options: SuccessorOptions) => {
    if (this.createError === "before") throw new Error("connection lost");
    assert.ok(!this.agentsById.has(options.agentId), "Paseo never gets a second create for one id");
    this.created.push(options);
    const patch = this.createHook?.(options) ?? {};
    await this.add(options.agentId, patch, { env: options.env, modeId: options.modeId, model: options.model, title: options.title });
    if (!patch.unseen) await this.attest(options.agentId, patch.env ?? options.env);
    if (this.createError === "after") throw new Error("reply lost");
    return { id: options.agentId };
  };
}

type Made = { directory: string; paseoHome: string };
async function setup(t: { after(fn: () => unknown): void }, o: { workspace?: Partial<Workspace>; config?: unknown; lead?: Patch; writeMs?: number; files?: Record<string, string>; facts?: (made: Made, base: HandoffFacts) => Partial<HandoffFacts>; overseer?: (made: Made) => Promise<string | null> } = {}) {
  const root = await tempDir(t as never, "follow-handoff-");
  const directory = join(root, "data"), paseoHome = join(root, "paseo"), cwd = join(root, "repo");
  await mkdir(join(directory, "hook-state"), { recursive: true });
  await mkdir(cwd, { recursive: true });
  const store = testStore(Store, directory, o.writeMs ?? 0);
  await store.mutate(s => { s.workspaces.push(workspace({ mainAgentId: "lead", prs: [], contributorAgentIds: ["helper"], ...o.workspace })); });
  const config = o.config === undefined ? CONFIG : o.config;
  if (config !== null) await writeFile(join(directory, HANDOFF_FILE), JSON.stringify(config));
  const host = new Host(paseoHome, cwd);
  await host.add("lead", o.lead ?? {}, { running: true });
  await host.add("helper");
  const timers = new FakeTimers();
  const sends: { to: string; text: string; messageId: string; queued: boolean }[] = [];
  /** `during`: what happens while the courier reads Paseo, before its own send. `chat`: what the successor's chat shows. */
  const delivery: { fail: ((to: string, text: string) => Error | null) | null; arrived: boolean | null; during: ((to: string) => Promise<void>) | null; chat: boolean | null | undefined } = { fail: null, arrived: false, during: null, chat: undefined };
  for (const [name, text] of Object.entries(o.files ?? {})) { await mkdir(dirname(join(directory, name)), { recursive: true }); await writeFile(join(directory, name), text); }
  const q = await testQueue(directory, {
    deliver: async (target, text, messageId, _by, _images, queued, fence) => {
      const error = delivery.fail?.(target.recipients[0]!, text);
      if (error) throw error;
      await delivery.during?.(target.recipients[0]!);
      fence?.();
      sends.push({ to: target.recipients[0]!, text, messageId, queued: !!queued });
      return target.recipients[0]!;
    },
    arrived: async () => delivery.arrived,
  });
  host.arrived = async (agentId, messageId) => delivery.chat !== undefined ? delivery.chat : sends.some(s => s.to === agentId && s.messageId === messageId);
  q.queue.register("message", { resolve: async item => ({ target: { workspaceId: "workspace", recipients: [item.ref.agentId!] } }), project: async () => undefined });
  const counts = { watches: 0, asked: 0, ask: null as string | null, jobs: 0, outside: 0 };
  const base: HandoffFacts = { watches: async () => () => counts.watches, asked: async () => () => counts.asked, inboxAsk: async () => () => counts.ask, runningJobs: async () => () => counts.jobs, outsideAsks: async () => () => counts.outside };
  const facts: HandoffFacts = { ...base, ...o.facts?.({ directory, paseoHome }, base) };
  const promoted: string[][] = [];
  const make = () => {
    const handoff = new MainHandoff({ directory, paseoHome, store, host, facts, overseerAgentId: () => o.overseer ? o.overseer({ directory, paseoHome }) : Promise.resolve("overseer"), timers, settleReadMs: 0, now: () => Date.now(),
      promoted: async (w, from, to) => { promoted.push([w, from, to]); } });
    handoff.attach(q.queue);
    host.attest = (id, env) => handoff.attest(opening(id, env));
    return handoff;
  };
  const handoff = make();
  await handoff.attest(opening("lead", ENV));
  store.onChanged = async state => { await handoff.observe(state); };
  t.after(async () => { handoff.close(); await handoff.idle(); q.queue.stop(); await q.queue.idle(); });
  const timersFile = (patch: Record<string, unknown> = {}, id = "lead") => writeFile(join(directory, "hook-state", `crons-${id}.json`), JSON.stringify({ at: Date.now(), count: 0, unknown: false, background: 0, ...patch }));
  await timersFile();
  const w = async () => (await store.snapshot()).workspaces[0]!;
  const input = { briefing: "The release is waiting on QA.", reason: "Context is large" };
  const plan = async (h = handoff) => await h.handOff("lead", input) as { blockers: string[]; planId: string | null };
  const confirm = async (h = handoff) => { const p = await plan(h); assert.deepEqual(p.blockers, []); return await h.handOff("lead", { ...input, confirm: true, planId: p.planId! }) as { successorAgentId: string }; };
  /** The lead's turn ends (its Stop hook reports first), and it goes idle. */
  const endTurn = async (h = handoff, outcome = "completed", turnId = "turn-1") => {
    await timersFile({ at: Date.now() + 1 });
    Object.assign(host.agentsById.get("lead")!, { status: "idle", activeTurn: null });
    await h.turnEnded("lead", outcome, turnId);
  };
  const quiet = async (h = handoff) => { assert.equal(await timers.fire(), HANDOFF_QUIET_MS); await h.idle(); };
  // Twice: what the handoff does after one drain can queue a message of its own.
  const deliver = async () => { for (let i = 0; i < 2; i++) { await q.queue.idle(); await handoff.idle(); } };
  const send = (to: string, id: string) => q.queue.enqueue({ id: `message:${to}:${id}`, kind: "message", key: "workspace", ref: { agentId: to }, messageId: id, text: `words ${id}`, priority: "now", state: "queued" });
  const handed = async () => { const { successorAgentId } = await confirm(); await endTurn(); await quiet(); await deliver(); return successorAgentId; };
  return { root, directory, paseoHome, cwd, store, host, handoff, make, queue: q.queue, qTimers: q.timers, timers, sends, delivery, counts, promoted, w, input, plan, confirm, endTurn, quiet, deliver, send, handed, timersFile };
}

test("a quiet lead hands off: one root successor with its exact settings, the role moves only after it goes quiet, and the briefing is queued alone", async t => {
  const f = await setup(t);
  const dry = await f.handoff.handOff("lead", f.input) as { blockers: string[]; planId: string; copies: Record<string, unknown> };
  assert.deepEqual(dry.blockers, []);
  assert.deepEqual(dry.copies, { workspaceId: "workspace", mode: "auto", model: "haiku", thinking: null, launchEnvironmentKeys: ENV_KEYS });
  assert.doesNotMatch(JSON.stringify(dry), new RegExp(SECRET));
  assert.equal(f.host.created.length, 0, "a dry run creates nothing");
  const done = await f.handoff.handOff("lead", { ...f.input, confirm: true, planId: dry.planId }) as { successorAgentId: string; state: string };
  const options = f.host.created[0]!;
  assert.deepEqual(options, { agentId: done.successorAgentId, idempotencyKey: options.idempotencyKey, workspaceId: "workspace", cwd: f.cwd, provider: "claude", modeId: "auto", model: "haiku", title: "Release lead", env: ENV });
  assert.equal((await f.w()).mainAgentId, "lead", "nothing moves inside the turn that asked");
  assert.equal((await f.w()).handoff!.state, "verified");
  assert.equal(f.sends.length, 0);
  await f.endTurn(); await f.quiet(); await f.deliver();
  const w = await f.w();
  assert.equal(w.mainAgentId, done.successorAgentId);
  assert.equal(w.mainGeneration, 1);
  assert.deepEqual(w.supersededLeads?.map(s => s.agentId), ["lead"]);
  assert.deepEqual(w.mainHistory?.map(c => [c.from, c.to, c.by, c.reason]), [["lead", done.successorAgentId, "agent:lead", "Context is large"]], "the existing Main agent changed badge, with Undo");
  assert.equal(w.handoff!.state, "promoted");
  assert.ok(w.handoff!.deliveredAt);
  assert.deepEqual(f.sends.map(s => [s.to, s.queued]), [[done.successorAgentId, true]], "queued behind a turn, never steered");
  assert.match(f.sends[0]!.text, /^Follow-up handoff [\s\S]*follow_accept_handoff[\s\S]*The release is waiting on QA\./);
  assert.equal(messageSender(f.sends[0]!.text).kind, "follow-up", "never read as the developer's words");
  assert.deepEqual(f.promoted, [["workspace", "lead", done.successorAgentId]]);
  // No environment value anywhere Follow-up writes.
  await f.store.flush(); await f.queue.flush();
  for (const file of ["state.json", "queue.json"]) assert.doesNotMatch(await readFile(join(f.directory, file), "utf8"), new RegExp(SECRET), file);
});

test("off by default: no settings file, a broken one, a workspace or a profile not allowed: refused before anything is created", async t => {
  for (const [config, expected] of [
    [null, /is off/], [{ enable_main_handoff: false, workspaces: ["workspace"], profiles: ["claude:auto"] }, /is off/],
    [{ enable_main_handoff: true, workspaces: ["workspace"], profiles: ["claude:auto"], extra: 1 }, /is off/],
    [{ enable_main_handoff: true, workspaces: ["elsewhere"], profiles: ["claude:auto"] }, /allowed handoffs in this workspace/],
    [{ enable_main_handoff: true, workspaces: ["workspace"], profiles: ["claude:bypassPermissions"] }, /kind of lead/],
    [{ enable_main_handoff: true, workspaces: ["workspace"] }, /kind of lead/],
  ] as const) {
    const f = await setup(t, { config });
    const p = await f.plan();
    assert.match(p.blockers.join(" "), expected);
    assert.equal(p.planId, null);
    assert.equal(await f.handoff.offered("claude", "workspace", "lead"), !!config && "extra" in config === false && config.enable_main_handoff && (config.workspaces as readonly string[]).includes("workspace"));
    assert.equal(f.host.created.length, 0);
  }
});

test("a restricted caller can never get a successor: every restriction, unknown field or unreadable value refuses before create", async t => {
  const cases: [string, (f: Awaited<ReturnType<typeof setup>>) => Promise<unknown> | unknown, RegExp][] = [
    ["plan mode", f => f.host.add("lead", {}, { running: true, modeId: "plan" }), /auto or bypassPermissions/],
    ["default mode", f => f.host.add("lead", {}, { running: true, modeId: "default" }), /auto or bypassPermissions/],
    ["acceptEdits", f => f.host.add("lead", {}, { running: true, modeId: "acceptEdits" }), /auto or bypassPermissions/],
    ["mode changed since it was saved", f => f.host.add("lead", { agent: { currentModeId: "plan" } }, { running: true }), /disagree/],
    ["system prompt", f => f.host.add("lead", { record: { config: { modeId: "auto", model: "haiku", systemPrompt: "Review only." } } }, { running: true }), /custom system prompt/],
    ["tool policy", f => f.host.add("lead", { record: { config: { modeId: "auto", model: "haiku", toolPolicy: { preapproved: [] } } } }, { running: true }), /tool policy/],
    ["saved MCP servers", f => f.host.add("lead", { record: { config: { modeId: "auto", model: "haiku", mcpServers: { x: { type: "stdio" } } } } }, { running: true }), /MCP servers/],
    ["provider options", f => f.host.add("lead", { record: { config: { modeId: "auto", model: "haiku", providerOptions: { disallowedTools: ["Bash"] } } } }, { running: true }), /provider options/],
    ["an unknown config key", f => f.host.add("lead", { record: { config: { modeId: "auto", model: "haiku", sandbox: "strict" } } }, { running: true }), /couldn't be read or has a field/],
    ["an unknown record key", f => f.host.add("lead", { record: { fences: ["push"] } }, { running: true }), /couldn't be read or has a field/],
    ["a missing record", f => f.host.record("lead", null), /couldn't be read/],
    ["a corrupt record", f => f.host.record("lead", "{"), /couldn't be read/],
    ["an unknown environment key", async f => { await f.handoff.attest(opening("lead", { ...ENV, REVIEW_FENCE: "1" })); await f.host.add("lead", { record: { launchEnv: { ...ENV, REVIEW_FENCE: "1" } } }, { running: true }); }, /env_keys\): REVIEW_FENCE/],
    ["an environment that differs from the saved one", f => f.handoff.attest(opening("lead", { ...ENV, SYNTHETIC_ROUTE: "another" })), /differs from the one Paseo saved/],
    ["an open hook of another plugin added a variable", f => f.handoff.attest(opening("lead", { ...ENV, GIT_CONFIG_COUNT: "1" })), /env_keys\): GIT_CONFIG_COUNT/],
    ["a reviewer title", f => f.host.add("lead", {}, { running: true, title: "Independent Reviewer" }), /reviewer/],
    ["a label", f => f.host.add("lead", { agent: { labels: { role: "gatekeeper" } }, record: { labels: { role: "gatekeeper" } } }, { running: true }), /labels/],
    ["another plugin's metadata", f => f.host.add("lead", { record: { metadata: { fence: true } } }, { running: true }), /stored data/],
    ["a subagent", f => f.host.add("lead", { agent: { labels: { "paseo.parent-agent-id": "helper" } } }, { running: true }), /not a subagent/],
    ["a recovery session", f => f.host.add("lead", { agent: { labels: { "follow-up.recovery": "true" } } }, { running: true }), /Recovery and Overseer|labels/],
    ["a background agent", f => f.host.add("lead", { agent: { background: true } }, { running: true }), /visible agent/],
    ["another provider", f => f.host.add("lead", { agent: { provider: "codex" }, record: { provider: "codex" } }, { running: true }), /Only Claude/],
    ["an unchecked Paseo version", f => { f.host.info = { ...f.host.info, version: "0.19.0" }; }, /checked on Paseo 0\.18\.2/],
    ["no creation lifecycle", f => { f.host.info = { version: "0.18.2", features: { nonAgentMessageQueue: true, agentBackgroundWork: true } }; }, /creationLifecycle/],
    ["no non-agent queue", f => { f.host.info = { version: "0.18.2", features: { creationLifecycle: true, agentBackgroundWork: true } }; }, /nonAgentMessageQueue/],
    ["Paseo unreachable", f => { f.host.serverInfo = async () => { throw new Error("down"); }; }, /couldn't be asked/],
  ];
  for (const [name, change, expected] of cases) {
    const f = await setup(t);
    await change(f);
    const p = await f.plan();
    assert.match(p.blockers.join(" "), expected, name);
    assert.equal(p.planId, null, name);
    assert.doesNotMatch(JSON.stringify(p), new RegExp(SECRET), name);
    await assert.rejects(f.handoff.handOff("lead", { ...f.input, confirm: true, planId: "forged" }), /plan/, name);
    assert.equal(f.host.created.length, 0, name);
  }
});

test("no launch environment seen since the plugin loaded: refused", async t => {
  const f = await setup(t);
  const reloaded = f.make();
  assert.match((await f.plan(reloaded)).blockers.join(" "), /hasn't seen its launch environment/);
});

test("only the recorded main may call: a contributor, the Overseer and a stranger are refused", async t => {
  const f = await setup(t);
  for (const caller of ["helper", "stranger", "overseer"]) {
    const p = await f.handoff.handOff(caller, f.input) as { blockers: string[]; planId: string | null };
    assert.equal(p.planId, null, caller);
    assert.match(p.blockers.join(" "), /recorded main agent/, caller);
  }
  // A plan is bound to who asked, what was asked and the main-role generation.
  const p = await f.plan();
  await assert.rejects(f.handoff.handOff("helper", { ...f.input, confirm: true, planId: p.planId! }), /plan isn't yours/);
  await assert.rejects(f.handoff.handOff("lead", { ...f.input, briefing: "Something else", confirm: true, planId: p.planId! }), /briefing or reason changed/);
  await f.store.mutate(s => { s.workspaces[0]!.mainGeneration = 7; });
  await assert.rejects(f.handoff.handOff("lead", { ...f.input, confirm: true, planId: p.planId! }), /main agent changed since the dry run/);
  assert.equal(f.host.created.length, 0);
});

test("anything in flight refuses, and so does anything that can't be checked", async t => {
  const cases: [string, (f: Awaited<ReturnType<typeof setup>>) => Promise<unknown> | unknown, RegExp][] = [
    ["a queued message", f => { f.queue.quietMs = 60_000; f.queue.capMs = 60_000; f.send("helper", "m1"); }, /still queued/],
    ["an unacknowledged batch", f => f.store.mutate(s => { s.workspaces[0]!.batches.push({ id: "b1", tasks: [], state: "sent", createdAt: new Date(clock).toISOString(), sentAt: new Date(clock).toISOString(), settledAt: null, messageId: "m", attempts: 1, result: "", recipientAgentId: "lead", contextPath: null, activityAt: null, acknowledgmentError: null, recoveryHandoffs: [] }); }), /unacknowledged/],
    ["an open question", f => f.store.mutate(s => { askQuestion(s.workspaces[0]!, "lead", { title: "Window", question: "How long?" } as never, "work-around", clock); }), /Questions still open/],
    ["an open PR of the lead's", f => f.store.mutate(s => { s.workspaces[0]!.prs.push(pr({ registeredAgentId: "lead" })); }), /own open PRs/],
    ["an open PR nobody registered", f => f.store.mutate(s => { s.workspaces[0]!.prs.push(pr()); }), /own open PRs/],
    ["an open task", f => f.store.mutate(s => { s.workspaces[0]!.obligations.push({ id: "o1", title: "Check the rollout", status: "pending", afterPrs: [], evidence: "", enable_follow_up: false, revision: 1 }); }), /task of yours still open/],
    ["a time trigger on a helper's task", f => f.store.mutate(s => { s.workspaces[0]!.obligations.push({ id: "o2", title: "Look again", status: "waiting", afterPrs: [], evidence: "", enable_follow_up: true, revision: 1, workingAgentId: "helper", createdBy: "helper", trigger: { event: "at", at: new Date(Date.now() + 3_600_000).toISOString() } as never }); }), /time trigger/],
    ["a check watch", f => { f.counts.watches = 1; }, /PR checks/],
    ["a question asked of it", f => { f.counts.asked = 1; }, /asked of you/],
    ["an ask in Needs you", f => { f.counts.ask = "Approve the release?"; }, /open ask in Needs you/],
    ["a background job", f => { f.counts.jobs = 1; }, /background job/],
    ["background work Paseo lists", f => f.host.add("lead", { agent: { backgroundWork: { count: 1 } } }, { running: true }), /Background work/],
    ["a permission prompt", f => f.host.add("lead", { agent: { pendingPermissions: [{}] } }, { running: true }), /permission prompt/],
    ["a running subagent", f => { f.host.children.set("lead", [{ status: "running" }]); }, /subagent of yours/],
    ["a working child agent", f => f.host.add("child", { agent: { labels: { "paseo.parent-agent-id": "lead" }, status: "running" } }), /you started is still working/],
    ["a finish callback it waits for", f => writeJson(join(f.paseoHome, "finish-subscriptions.json"), [{ id: "s", callerAgentId: "lead", childAgentId: "other" }]), /finish callback/],
    ["a finish callback waiting on it", f => writeJson(join(f.paseoHome, "finish-subscriptions.json"), [{ id: "s", callerAgentId: "other", childAgentId: "lead" }]), /finish callback/],
    ["an unreadable finish-callback file", f => writeJson(join(f.paseoHome, "finish-subscriptions.json"), { not: "a list" }), /Couldn't check finish callbacks/],
    ["a pull request watch", f => writeJson(join(f.paseoHome, "change-request-watches.json"), [{ url: "https://github.com/example/app/pull/1", watchers: [{ agentId: "lead" }] }]), /pull request watch/],
    ["an unreadable watch file", f => writeFile(join(f.paseoHome, "change-request-watches.json"), "{"), /Couldn't check pull request watches/],
    ["a heartbeat", f => { f.host.scheduleRows = [{ status: "active", target: { type: "agent", agentId: "lead" } }]; }, /heartbeat or schedule/],
    ["a paused schedule", f => { f.host.scheduleRows = [{ status: "paused", target: { type: "agent", agentId: "lead" } }]; }, /heartbeat or schedule/],
    ["schedules Paseo can't list", f => { f.host.scheduleRows = "error"; }, /Couldn't check heartbeats and schedules/],
    ["a schedule target it doesn't know", f => { f.host.scheduleRows = [{ status: "active", target: { type: "fleet" } }]; }, /Couldn't check heartbeats and schedules/],
    ["no report of session timers", f => rm(join(f.directory, "hook-state", "crons-lead.json"), { force: true }), /hasn't reported your session timers/],
    ["a session timer", f => f.timersFile({ count: 1 }), /session timer/],
    ["a timer tool run since the last report", f => f.timersFile({ count: null, unknown: true }), /changed or weren't reported/],
    ["background work Claude doesn't report", f => f.timersFile({ background: null }), /didn't report its background work/],
    ["background work Claude reports and Paseo doesn't", f => f.timersFile({ background: 1 }), /still had background work/],
    ["a durable cron in the folder", f => writeJson(join(f.cwd, ".claude", "scheduled_tasks.json"), { tasks: [{ id: "1" }] }), /durable Claude scheduled tasks/],
    ["Session Guard", f => { f.host.held = true; }, /Session Guard/],
  ];
  for (const [name, change, expected] of cases) {
    const f = await setup(t);
    await change(f);
    const p = await f.plan();
    assert.match(p.blockers.join(" "), expected, name);
    assert.equal(p.planId, null, name);
    assert.equal(f.host.created.length, 0, name);
  }
});
async function writeJson(path: string, value: unknown) { await mkdir(dirname(path), { recursive: true }); await writeFile(path, JSON.stringify(value)); }

test("what doesn't involve the lead doesn't refuse: a helper's PR and task, a schedule that starts new agents, a finished PR", async t => {
  const f = await setup(t);
  await f.store.mutate(s => {
    s.workspaces[0]!.prs.push(pr({ registeredAgentId: "helper" }), pr({ key: "example/app#2", number: 2, registeredAgentId: "lead", snapshot: { ...pr().snapshot!, state: "MERGED" } }));
    s.workspaces[0]!.obligations.push({ id: "o1", title: "Helper's own", status: "working", afterPrs: [], evidence: "", enable_follow_up: false, revision: 1, workingAgentId: "helper", createdBy: "helper" });
  });
  f.host.scheduleRows = [{ status: "active", target: { type: "new-agent" } }, { status: "completed", target: { type: "agent", agentId: "lead" } }];
  const successor = await f.handed();
  const w = await f.w();
  assert.equal(w.mainAgentId, successor);
  assert.deepEqual(w.prs.map(p => [p.key, p.registeredAgentId]), [["example/app#1", "helper"], ["example/app#2", "lead"]], "nothing is migrated");
});

test("a create hook that changes the successor stops the handoff before promotion; the successor is never picked and nothing is archived", async t => {
  const cases: [string, (o: SuccessorOptions) => Patch, RegExp][] = [
    ["a rewritten mode", () => ({ record: { lastModeId: "bypassPermissions", config: { modeId: "bypassPermissions", model: "haiku" }, runtimeInfo: { modeId: "bypassPermissions" } }, agent: { currentModeId: "bypassPermissions" } }), /permission mode differs/],
    ["an added variable", o => ({ record: { launchEnv: { ...o.env, EXTRA: "1" } }, env: { ...o.env, EXTRA: "1" } }), /env_keys\): EXTRA/],
    ["a dropped variable", () => ({ record: { launchEnv: {} }, env: {} }), /launch environment differs/],
    ["a changed value", o => ({ record: { launchEnv: { ...o.env, SYNTHETIC_ROUTE: "x" } }, env: { ...o.env, SYNTHETIC_ROUTE: "x" } }), /launch environment differs/],
    ["an added system prompt", () => ({ record: { config: { modeId: "auto", model: "haiku", systemPrompt: "x" } } }), /system prompt/],
    ["a parent", () => ({ agent: { labels: { "paseo.parent-agent-id": "lead" } }, record: { labels: { "paseo.parent-agent-id": "lead" } } }), /labels/],
    ["another model", () => ({ record: { config: { modeId: "auto", model: "opus" } }, agent: { model: "opus" } }), /model differs/],
    ["runtime controls", () => ({ record: { controls: [{ id: "fast", value: true }] } }), /controls differs/],
    ["an unknown record key", () => ({ record: { fences: [] } }), /couldn't be read/],
  ];
  for (const [name, hook, expected] of cases) {
    const f = await setup(t);
    f.host.createHook = hook;
    const p = await f.plan();
    await assert.rejects(f.handoff.handOff("lead", { ...f.input, confirm: true, planId: p.planId! }), expected, name);
    const w = await f.w();
    assert.equal(w.mainAgentId, "lead", name);
    assert.equal(w.handoff!.state, "stopped", name);
    assert.doesNotMatch(w.handoff!.note!, new RegExp(SECRET), name);
    assert.ok(neverPicked(w).has(w.handoff!.successor), `${name}: never picked`);
    assert.ok(!f.host.agentsById.get(w.handoff!.successor)!.archivedAt, `${name}: never archived`);
    assert.deepEqual(f.timers.pending, [], name);
  }
});

test("two calls make one successor, and so does a lost reply or a restart after create", async t => {
  const f = await setup(t);
  const p = await f.plan();
  const both = await Promise.allSettled([1, 2].map(() => f.handoff.handOff("lead", { ...f.input, confirm: true, planId: p.planId! })));
  assert.deepEqual(both.map(r => r.status).sort(), ["fulfilled", "rejected"], "a plan runs once");
  const first = (await f.w()).handoff!.successor;
  assert.equal((await f.confirm()).successorAgentId, first, "asking again picks the same successor up");
  assert.equal(f.host.created.length, 1);

  const lost = await setup(t);
  lost.host.createError = "after";
  const made = await lost.confirm();
  assert.equal(lost.host.created.length, 1);
  assert.equal((await lost.w()).handoff!.successor, made.successorAgentId);

  // The worker restarts after create: the unmoved handoff stops; the next call reuses the intent, once Follow-up has
  // seen the successor's session open again (its saved launch environment never stands in).
  const crashed = await setup(t);
  const one = await crashed.confirm();
  const key = crashed.host.created[0]!.idempotencyKey;
  crashed.handoff.close();
  const again = crashed.make();
  await again.recover();
  assert.equal((await crashed.w()).handoff!.state, "stopped");
  assert.match((await crashed.w()).handoff!.note!, /restarted/);
  await again.attest(opening("lead", ENV, { reason: "resume" }));
  again.sending("lead")(true); await again.idle();
  await assert.rejects(crashed.confirm(again), /didn't see the successor's launch environment/);
  await again.attest(opening(one.successorAgentId, ENV, { reason: "resume" }));
  assert.equal((await crashed.confirm(again)).successorAgentId, one.successorAgentId);
  assert.equal(crashed.host.created.length, 1);
  assert.equal((await crashed.w()).handoff!.creationKey, key);

  // A create that never happened keeps the same id and key.
  const early = await setup(t);
  early.host.createError = "before";
  await assert.rejects(early.confirm(), /didn't create the successor/);
  const intent = (await early.w()).handoff!;
  early.host.createError = null;
  assert.equal((await early.confirm()).successorAgentId, intent.successor);
  assert.equal(early.host.created[0]!.idempotencyKey, intent.creationKey);
});

test("the intent is on disk before Paseo is asked to create", async t => {
  // A batching store, as the worker's is: only an explicit flush puts the intent on disk in time.
  const f = await setup(t, { writeMs: 60_000 });
  await f.store.flush();
  const create = f.host.create;
  let onDisk: string | null = null;
  f.host.create = async options => { onDisk = await readFile(join(f.directory, "state.json"), "utf8"); return create(options); };
  const { successorAgentId } = await f.confirm();
  const saved = JSON.parse(onDisk!) as State;
  assert.equal(saved.workspaces[0]!.handoff!.successor, successorAgentId);
  assert.equal(saved.workspaces[0]!.handoff!.state, "creating");
  assert.doesNotMatch(onDisk!, new RegExp(SECRET));
});

test("the role stays put when anything happens before the lead has been quiet", async t => {
  const cases: [string, (f: Awaited<ReturnType<typeof setup>>) => Promise<unknown>, RegExp][] = [
    ["a new turn", async f => { await f.endTurn(); await f.handoff.turnStarted("lead", "turn-2"); }, /new turn started/],
    ["a canceled turn", f => f.endTurn(f.handoff, "canceled"), /didn't complete/],
    ["another turn ending", f => f.endTurn(f.handoff, "completed", "turn-0"), /different turn/],
    ["the successor prompted", async f => { await f.endTurn(); await f.handoff.turnStarted((await f.w()).handoff!.successor, "x"); }, /successor was prompted/],
    ["the developer changing the main agent", async f => { await f.endTurn(); await f.store.mutate(s => { controlWorkspace(s, { workspaceId: "workspace", mainAgentId: "helper" }); }); }, /developer changed/],
    ["another claim", async f => { await f.endTurn(); await f.store.mutate(s => { setMainAgent(s.workspaces[0]!, "helper", "claim", Date.now(), { by: "agent:helper" }); }); }, /main agent changed/],
    ["a question asked during the wait", async f => { await f.endTurn(); await f.store.mutate(s => { askQuestion(s.workspaces[0]!, "lead", { title: "Late", question: "Still?" } as never, "work-around", clock); }); await f.quiet(); }, /Questions still open/],
    ["a message queued during the wait", async f => { await f.endTurn(); f.queue.quietMs = 3_600_000; f.queue.capMs = 3_600_000; f.send("helper", "late"); await f.quiet(); }, /queued/],
    ["a child finishing: its callback to the lead", async f => { await f.endTurn(); await writeJson(join(f.paseoHome, "finish-subscriptions.json"), [{ id: "s", callerAgentId: "lead", childAgentId: "child" }]); await f.quiet(); }, /finish callback/],
    ["a heartbeat made in the turn", async f => { await f.endTurn(); f.host.scheduleRows = [{ status: "active", target: { type: "agent", agentId: "lead" } }]; await f.quiet(); }, /heartbeat/],
    ["a session timer reported at the end of the turn", async f => { await f.endTurn(); await f.timersFile({ at: Date.now() + 5, count: 1 }); await f.quiet(); }, /session timer/],
    ["no timer report after the turn", async f => { await f.endTurn(); await f.timersFile({ at: 1 }); await f.quiet(); }, /weren't reported after the turn/],
    ["a message that reached the lead", async f => { await f.endTurn(); f.host.agentsById.get("lead")!.lastUserMessageAt = new Date(Date.now() + 1_000).toISOString(); await f.quiet(); }, /message reached the old lead/],
    ["the successor changed", async f => { await f.endTurn(); f.host.agentsById.get((await f.w()).handoff!.successor)!.currentModeId = "bypassPermissions"; await f.quiet(); }, /disagree/],
    ["the lead's mode changed", async f => { await f.endTurn(); await f.host.add("lead", {}, { modeId: "bypassPermissions" }); await f.quiet(); }, /settings changed|differs/],
    ["handoffs turned off", async f => { await f.endTurn(); await rm(join(f.directory, HANDOFF_FILE), { force: true }); await f.quiet(); }, /is off/],
  ];
  for (const [name, change, expected] of cases) {
    const f = await setup(t);
    await f.confirm();
    await change(f);
    await f.handoff.idle(); await f.deliver();
    const w = await f.w();
    assert.notEqual(w.mainAgentId, w.handoff!.successor, name);
    assert.equal(w.handoff!.state, "stopped", name);
    assert.match(w.handoff!.note!, expected, name);
    assert.ok(!f.sends.some(s => s.text.startsWith("Follow-up handoff")), name);
  }
});

test("other messages to the successor wait for accept_handoff; only the successor, with the role unchanged, can accept", async t => {
  const f = await setup(t);
  const successor = await f.handed();
  f.send(successor, "later");
  await f.deliver();
  assert.equal(f.sends.length, 1, "only the briefing so far");
  assert.equal(f.queue.get(`message:${successor}:later`)!.reason, HANDOFF_HOLD);
  await assert.rejects(f.handoff.accept("lead"), /No handoff names you/);
  await assert.rejects(f.handoff.accept("helper"), /No handoff names you/);
  assert.equal((await f.handoff.accept(successor) as { accepted: boolean }).accepted, true);
  await f.deliver();
  assert.deepEqual(f.sends.map(s => [s.to, s.queued]), [[successor, true], [successor, true]], "released behind the accepting turn, never steered into it");
  assert.equal((await f.w()).handoff!.state, "accepted");
  assert.equal((await f.w()).handoff!.briefing, null);
  assert.equal((await f.handoff.accept(successor) as { alreadyAccepted?: boolean }).alreadyAccepted, true);
});

test("Undo wins: the old lead leads again, the successor is set aside, the pending briefing and accept are off; a stale Undo is refused", async t => {
  const f = await setup(t);
  f.delivery.fail = () => new Error("socket closed");
  const successor = await f.handed();
  assert.equal((await f.w()).handoff!.deliveredAt, null);
  await assert.rejects(f.store.mutate(s => { controlWorkspace(s, { workspaceId: "workspace", mainAgentId: "lead", mainGeneration: 0 }); }), /changed again/);
  assert.equal((await f.w()).mainAgentId, successor);
  await f.store.mutate(s => { controlWorkspace(s, { workspaceId: "workspace", mainAgentId: "lead", mainGeneration: 1 }); });
  const w = await f.w();
  assert.equal(w.mainAgentId, "lead");
  assert.equal(w.handoff!.state, "ended");
  assert.deepEqual(w.supersededLeads?.map(s => s.agentId), [successor], "the old lead is restored; the successor set aside");
  await assert.rejects(f.handoff.accept(successor), /nothing to accept/);
  f.delivery.fail = null;
  await f.queue.retry(handoffItemId("workspace", w.handoff!.id)).catch(() => undefined);
  await f.deliver();
  assert.equal(f.sends.length, 0, "an undone handoff's briefing never goes");
  assert.equal((await f.w()).mainAgentId, "lead", "a cancelled briefing rolls nothing back");
});

test("a superseded lead is never picked or claimed back, and a stale discovery row moves nothing", async t => {
  const f = await setup(t);
  const successor = await f.handed();
  const w = structuredClone(await f.w());
  assert.deepEqual([...neverPicked(w)], ["lead"]);
  for (const requested of ["developer", "self"] as const)
    assert.match(checkMainClaim(w, "lead", requested, null, Date.now() + 86_400_000).blockers.join(" "), /Only the developer/);
  const state = structuredClone(await f.store.snapshot()) as State;
  applyDiscovery(state, [{ id: "workspace", title: "x", mainAgentId: "helper", replacesMainAgentId: successor, messageAt: null }], Date.now());
  assert.equal(state.workspaces[0]!.mainAgentId, successor, "read before the role moved");
  controlWorkspace(state, { workspaceId: "workspace", mainAgentId: "lead" });
  assert.equal(state.workspaces[0]!.supersededLeads?.some(s => s.agentId === "lead"), false, "the developer restores it deliberately");
});

test("a late answer to the old lead reaches whoever leads now, even two handoffs on", async t => {
  const f = await setup(t);
  const successor = await f.handed();
  await f.handoff.accept(successor);
  const route = await f.handoff.guard.route({ kind: "answer", key: "workspace" } as never, { workspaceId: "workspace", recipients: ["lead", successor] });
  assert.deepEqual(route, { target: { workspaceId: "workspace", recipients: [successor] }, behindTurn: true });
  // A second generation needs no reopening: the successor was opened by Paseo's create, which this worker saw.
  Object.assign(f.host.agentsById.get(successor)!, { status: "running", activeTurn: { turnId: "turn-9" } });
  await f.timersFile({}, successor);
  const dry = await f.handoff.handOff(successor, f.input) as { blockers: string[]; planId: string };
  assert.deepEqual(dry.blockers, []);
  const third = await f.handoff.handOff(successor, { ...f.input, confirm: true, planId: dry.planId }) as { successorAgentId: string };
  await f.timersFile({ at: Date.now() + 1 }, successor);
  Object.assign(f.host.agentsById.get(successor)!, { status: "idle", activeTurn: null, lastUserMessageAt: null });
  await f.handoff.turnEnded(successor, "completed", "turn-9"); await f.quiet(); await f.deliver();
  assert.equal((await f.w()).mainAgentId, third.successorAgentId);
  assert.deepEqual((await f.w()).supersededLeads?.map(s => s.agentId), ["lead", successor]);
  await f.handoff.accept(third.successorAgentId);
  const late = await f.handoff.guard.route({ kind: "answer", key: "workspace" } as never, { workspaceId: "workspace", recipients: ["lead"] });
  assert.deepEqual(late, { target: { workspaceId: "workspace", recipients: [third.successorAgentId] }, behindTurn: true });
});

test("only a successor that can't take the briefing gives the role back; silence never does", async t => {
  const f = await setup(t);
  f.delivery.fail = () => new Error("Paseo didn't answer"); f.delivery.arrived = null;
  const successor = await f.handed();
  for (let i = 0; i < 4; i++) { await f.qTimers.fire(); await f.deliver(); }
  assert.equal((await f.w()).mainAgentId, successor, "an unconfirmed send is not a failure");
  assert.equal((await f.w()).handoff!.state, "promoted");

  const gone = await setup(t);
  gone.delivery.fail = to => to === "lead" ? null : new ConversationGone(to, "Conversation not found");
  const lost = await gone.handed();
  const w = await gone.w();
  assert.equal(w.mainAgentId, "lead");
  assert.equal(w.handoff!.state, "rolled_back");
  assert.deepEqual(w.supersededLeads?.map(s => s.agentId), [lost]);
  assert.equal(w.mainGeneration, 2);
});

test("a promoted handoff whose briefing the queue lost is checked in the chat before it is sent again", async t => {
  for (const arrived of [true, false]) {
    const f = await setup(t);
    f.delivery.fail = () => new Error("lost");
    f.delivery.arrived = null;
    await f.handed();
    const id = handoffItemId("workspace", (await f.w()).handoff!.id);
    // A crash between promotion and the queue's write: the record is promoted, the queue has no copy.
    (f.queue as unknown as { items: Map<string, unknown> }).items.delete(id);
    f.delivery.fail = null; f.delivery.arrived = arrived;
    const again = f.make();
    await again.recover(); await f.queue.idle(); await again.idle();
    await until(async () => !!(await f.w()).handoff!.deliveredAt, "a receipt");
    assert.equal(f.sends.length, arrived ? 0 : 1, arrived ? "found in the chat: never twice" : "not there: sent");
  }
});

test("launch environment variables are copied only when the developer names them: none by default", async t => {
  const f = await setup(t, { config: { enable_main_handoff: true, workspaces: ["workspace"], profiles: ["claude:auto"] } });
  const p = await f.plan();
  assert.match(p.blockers.join(" "), /hasn't allowed a handoff to copy \(env_keys\): SYNTHETIC_ROUTE, ENABLE_CLAUDEAI_MCP_SERVERS|\(env_keys\): ENABLE_CLAUDEAI_MCP_SERVERS, SYNTHETIC_ROUTE/);
  assert.equal(p.planId, null);
  // A lead with no launch environment at all needs no list.
  const plain = await setup(t, { config: { enable_main_handoff: true, workspaces: ["workspace"], profiles: ["claude:auto"] } });
  await plain.host.add("lead", {}, { running: true, env: {} });
  await plain.handoff.attest(opening("lead", {}));
  await plain.confirm();
  assert.deepEqual(plain.host.created[0]!.env, {});
});

test("a turn that ends before the successor is ready moves nothing, and a successor under another id is refused", async t => {
  const cut = await setup(t);
  const create = cut.host.create;
  cut.host.create = async options => { const made = await create(options); await cut.handoff.turnEnded("lead", "canceled", "turn-1"); return made; };
  await assert.rejects(cut.confirm(), /changed while the successor was being made/);
  assert.equal((await cut.w()).handoff!.state, "stopped");
  assert.match((await cut.w()).handoff!.note!, /ended before the successor was ready/);

  const other = await setup(t);
  const agent = other.host.agent;
  other.host.agent = async id => { const a = await agent(id); return a && id !== "lead" ? { ...a, id: "someone-else" } : a; };
  await assert.rejects(other.confirm(), /another agent than the successor/);
  assert.equal((await other.w()).mainAgentId, "lead");
});

test("a main-role change between resolving a message and sending it resolves it again: nothing goes to the old target", async t => {
  const f = await setup(t);
  const successor = await f.handed();
  await f.handoff.accept(successor);
  await f.deliver();
  const before = f.sends.length;
  let moved = false, resolved = 0;
  f.queue.register("message", {
    resolve: async () => { resolved++; return { target: { workspaceId: "workspace", recipients: [(await f.w()).mainAgentId] } }; },
    project: async item => { if (item.state === "sending" && !moved) { moved = true; await f.store.mutate(s => { controlWorkspace(s, { workspaceId: "workspace", mainAgentId: "helper" }); }); } },
  });
  f.send(successor, "fenced");
  await f.deliver();
  assert.deepEqual(f.sends.slice(before).map(s => s.to), ["helper"]);
  assert.equal(resolved, 2);
});

test("supersession lasts until the developer restores it, however many handoffs follow", () => {
  const w = { mainAgentId: "now" } as Parameters<typeof supersede>[0];
  for (let i = 0; i < 200; i++) supersede(w, `lead-${i}`, "h", new Date(clock).toISOString());
  assert.equal(w.supersededLeads!.length, 200);
  assert.ok(neverPicked(w).has("lead-0"));
});

test("automatic succession from a successor read closed past 30 minutes never picks a superseded lead or an unused successor", async t => {
  const f = await setup(t);
  const successor = await f.handed();
  const iso = (ms: number) => new Date(ms).toISOString();
  const root = (id: string, status: string, written: number): Agent => ({ id, workspaceId: "workspace", provider: "claude", cwd: "/fixture", createdAt: iso(clock), status, activeTurn: null, labels: {}, lastUserMessageAt: iso(written), pendingPermissions: [] } as unknown as Agent);
  const pick = async (agents: Agent[], patch: Partial<Workspace> = {}) => {
    const client = {
      fetchAgents: async () => ({ entries: agents.map(a => ({ agent: structuredClone(a) })), pageInfo: { hasMore: false, nextCursor: null } }),
      fetchWorkspaces: async () => ({ entries: [{ id: "workspace", name: "Synthetic", projectId: "project" }], pageInfo: { hasMore: false, nextCursor: null } }),
      listProjects: async () => ({ projects: [] }),
      fetchAgent: async (id: string) => { const a = agents.find(a => a.id === id); return a ? { agent: structuredClone(a) } : null; },
      fetchAgentTimeline: async () => ({ entries: [], startCursor: null, endCursor: null, hasOlder: false, error: null, gap: false, staleCursor: false }),
      listProviderSubagents: async () => ({ subagents: [] }),
    } as unknown as Daemon;
    const gateway = new PaseoGateway((async work => work(client)) as typeof withDaemon, new SessionGuard(f.directory), async () => false, HistoryCache.at(f.directory), () => clock);
    const w = { ...structuredClone(await f.w()), mainHistory: [], mainClosedSince: iso(clock - 3_600_000), ...patch };
    return (await gateway.discover({ version: 1, workspaces: [w] } as unknown as State))[0]!;
  };
  // The old lead was written to last, so without the mark it would be the pick.
  const two = await pick([root(successor, "closed", clock), root("lead", "idle", clock + 2_000), root("helper", "idle", clock + 1_000)]);
  assert.equal(two.mainAgentId, "helper");
  const alone = await pick([root(successor, "closed", clock), root("lead", "idle", clock + 2_000)]);
  assert.equal(alone.mainAgentId, successor, "nobody eligible: the role stays");
  // Until the briefing is delivered the handoff decides: succession doesn't take the role from its successor.
  const outstanding = await pick([root("helper", "idle", clock + 1_000)], { handoff: { ...(await f.w()).handoff!, state: "promoted", deliveredAt: null } });
  assert.equal(outstanding.mainAgentId, successor);
  const unused = await pick([root("lead", "closed", clock), root("candidate", "idle", clock + 2_000)], { mainAgentId: "lead", supersededLeads: [], handoff: { ...(await f.w()).handoff!, from: "lead", successor: "candidate", state: "stopped" } });
  assert.equal(unused.mainAgentId, "lead");
});

test("the old lead's finished flag goes without a click; its asks and everyone else's rows stay as they were", async t => {
  const f = await setup(t);
  const inbox = testStore(Inbox, f.directory, { enabled: async () => ({ enable_inbox: false, enable_inbox_pr_closed: false }), directory: {} as never, sources: {} as never, guard: async () => [] });
  t.after(() => inbox.stop());
  const at = new Date(clock).toISOString();
  const ask = briefSchema.parse({ id: "brief-1", turnId: "t", source: "agent", kind: "decision", ask: "Which window?", sourceLine: null, at, decisions: [] });
  const flag = (reason: string) => ({ reasons: [{ reason, detail: reason, dedupeKey: reason, at }], since: at });
  await inbox.store.mutate(state => {
    state.entries.lead = { ...newEntry("lead"), needs: flag("finished") as never };
    state.entries.helper = { ...newEntry("helper"), needs: flag("finished") as never, brief: ask };
    state.entries.asking = { ...newEntry("asking"), needs: flag("finished") as never, brief: ask, snooze: { until: "next-event", at } };
    state.entries.failed = { ...newEntry("failed"), needs: flag("error") as never };
  });
  // Read from the inbox's own record: with the inbox off, or an agent the cached list doesn't know, the ask still counts.
  assert.equal(await inbox.openAsk("asking"), "Which window?", "a snoozed ask is still open");
  assert.equal(await inbox.openAsk("lead"), null, "a finish that asks nothing");
  const kept = structuredClone((await inbox.store.snapshot()).entries.helper);
  await inbox.handedOn("lead");
  await inbox.handedOn("failed");
  const after = (await inbox.store.snapshot()).entries;
  assert.equal(after.lead!.needs, null);
  assert.ok(after.failed!.needs, "any other flag stays");
  assert.deepEqual(after.helper, kept, "another agent's Needs-you item survives as it was");
  assert.equal(await inbox.openAsk("helper"), "Which window?");
});

test("a Wait job without its exit receipt counts as running, however old: only a receipt says it ended", async t => {
  const directory = await tempDir(t as never, "follow-handoff-jobs-");
  const jobs = new WaitJobs(directory, null);
  t.after(() => jobs.close());
  const job = async (id: string, files: Record<string, string>) => { const path = join(directory, "jobs", "lead", id); await mkdir(path, { recursive: true }); for (const [file, text] of Object.entries(files)) await writeFile(join(path, file), text); };
  assert.equal(jobs.running("lead"), 0);
  await job("a", { started: "", timeout: "60" });
  await job("b", { started: "", "result.json": JSON.stringify({ exitCode: 0 }) });
  await job("c", {});
  await job("d", { started: "" });
  // Long past any limit: without timeout(1) the runner runs a command unbounded, and a killed one writes nothing.
  const old = new Date(Date.now() - 30 * 24 * 3600_000);
  for (const id of ["a", "d"]) await utimes(join(directory, "jobs", "lead", id, "started"), old, old);
  assert.equal(jobs.running("lead"), 2, "a started job without a receipt, with or without a time limit");
  for (const receipt of ["", "{", JSON.stringify({ exitCode: "done" })]) {
    await job("e", { started: "", "result.json": receipt });
    assert.throws(() => jobs.running("lead"), Error, `a receipt the runner didn't write: ${JSON.stringify(receipt)}`);
  }
});

test("lists carry the main-role generation Undo needs, and none of the handoff's record", async t => {
  const f = await setup(t);
  await f.handed();
  const entry = listEntry(await f.w()) as Record<string, unknown>;
  assert.equal(entry.mainGeneration, 1);
  assert.equal("handoff" in entry, false);
  assert.equal("supersededLeads" in entry, false);
});

test("a successor that still owes its accept keeps the tools after handoffs are turned off", async t => {
  const f = await setup(t);
  const successor = await f.handed();
  await rm(join(f.directory, HANDOFF_FILE), { force: true });
  assert.equal(await f.handoff.offered("claude", "workspace", successor), true);
  assert.equal(await f.handoff.offered("claude", "workspace", "lead"), false);
  await f.handoff.accept(successor);
  assert.equal(await f.handoff.offered("claude", "workspace", successor), false);
});

test("a successor archived before it got the briefing gives the role back; with the old lead gone too the handoff just ends", async t => {
  for (const oldGone of [false, true]) {
    const f = await setup(t);
    await f.confirm();
    const successor = (await f.w()).handoff!.successor;
    const gone = new Date(clock).toISOString();
    // Archived as soon as the role moved, before the briefing could go.
    const promote = f.queue.enqueue.bind(f.queue);
    f.queue.enqueue = input => {
      if (input.kind === "handoff") { f.host.agentsById.get(successor)!.archivedAt = gone; if (oldGone) f.host.agentsById.get("lead")!.archivedAt = gone; }
      return promote(input);
    };
    await f.endTurn(); await f.quiet(); await f.deliver();
    await until(async () => (await f.w()).handoff!.state !== "promoted", "the briefing's channel decides");
    const w = await f.w();
    assert.equal(f.sends.length, 0);
    assert.deepEqual([w.mainAgentId, w.handoff!.state], oldGone ? [successor, "ended"] : ["lead", "rolled_back"]);
    if (oldGone) assert.match(w.handoff!.note!, /old lead is gone too/);
  }
});

test("an old lead that can't be looked up isn't taken for gone: the role stays and the next start asks again", async t => {
  for (const how of ["archived", "conversation gone"] as const) {
    const f = await setup(t);
    await f.confirm();
    const successor = (await f.w()).handoff!.successor;
    const lookup = f.host.agent;
    const enqueue = f.queue.enqueue.bind(f.queue);
    const unreadable = async (id: string) => { if (id === "lead") throw new Error("Paseo didn't answer"); return lookup(id); };
    f.queue.enqueue = input => {
      if (input.kind === "handoff") {
        if (how === "archived") f.host.agentsById.get(successor)!.archivedAt = new Date(clock).toISOString();
        else f.delivery.fail = to => to === successor ? new ConversationGone(to, "Conversation not found") : null;
        f.host.agent = unreadable;
      }
      return enqueue(input);
    };
    await f.endTurn(); await f.quiet(); await f.deliver();
    const id = handoffItemId("workspace", (await f.w()).handoff!.id);
    await until(() => !f.queue.list().items.some(i => i.id === id && i.state !== "failed"), "the briefing is decided");
    await f.handoff.idle();
    assert.deepEqual([(await f.w()).mainAgentId, (await f.w()).handoff!.state], [successor, "promoted"], how);
    f.host.agent = lookup; f.queue.enqueue = enqueue;
    const again = f.make();
    await again.recover(); await f.queue.idle(); await again.idle();
    await until(async () => (await f.w()).handoff!.state === "rolled_back", `asked again (${how})`);
    assert.equal((await f.w()).mainAgentId, "lead", how);
  }
});

// ---- what the independent review of the first build found ------------------------------------------------------------

type Fixture = Awaited<ReturnType<typeof setup>>;
const blockersOf = async (f: Fixture, h = f.handoff) => (await f.plan(h)).blockers.join(" ");
const stoppedWith = async (f: Fixture, expected: RegExp, name: string) => {
  const w = await f.w();
  assert.equal(w.mainAgentId, "lead", name);
  assert.equal(w.handoff!.state, "stopped", name);
  assert.match(w.handoff!.note!, expected, name);
  assert.ok(!f.sends.some(s => s.text.startsWith("Follow-up handoff")), name);
};
const pause = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
/** Puts a folder where state.json goes, so the store's atomic rename fails until the returned function runs. */
async function breakDisk(f: Fixture, file = "state.json") {
  const path = join(f.directory, file);
  await rm(path, { force: true });
  await mkdir(join(path, "in-the-way"), { recursive: true });
  return () => rm(path, { recursive: true, force: true });
}

test("a successor whose launch Follow-up didn't see, or with another title, is never promoted", async t => {
  const unseen = await setup(t);
  unseen.host.createHook = () => ({ unseen: true });
  await assert.rejects(unseen.confirm(), /didn't see the successor's launch environment/);
  await stoppedWith(unseen, /didn't see the successor's launch environment/, "never seen");
  const titled = await setup(t);
  titled.host.createHook = () => ({ record: { title: "Another title" }, agent: { title: "Another title" } });
  await assert.rejects(titled.confirm(), /saved title differs/);
  const cases: [string, (f: Fixture, successor: string) => unknown, RegExp][] = [
    ["its session closed, so nothing of its launch is held", (f, id) => f.handoff.closed(id), /didn't see the successor's launch environment/],
    ["its saved and live title changed", (f, id) => f.host.add(id, {}, { env: ENV, title: "Another title" }), /title differs/],
    ["only its live title", (f, id) => { f.host.agentsById.get(id)!.title = "Another title"; }, /title differs/],
    ["saved features", (f, id) => f.host.add(id, { record: { controls: [], features: [{ id: "fast" }] } }, { env: ENV }), /features differs/],
    ["background work of its own", (f, id) => { f.host.agentsById.get(id)!.backgroundWork = { count: 1 }; }, /successor has background work/],
    ["permission prompts Paseo doesn't report", (f, id) => { delete f.host.agentsById.get(id)!.pendingPermissions; }, /successor isn't idle/],
  ];
  for (const [name, change, expected] of cases) {
    const f = await setup(t);
    const { successorAgentId } = await f.confirm();
    await change(f, successorAgentId);
    await f.endTurn(); await f.quiet(); await f.deliver();
    await stoppedWith(f, expected, name);
  }
});

test("no error text from Paseo, a store or a file reaches a caller, the record or a log", async t => {
  const logged: string[] = [];
  const original = { warn: console.warn, log: console.log, error: console.error };
  for (const level of ["warn", "log", "error"] as const) console[level] = (...args: unknown[]) => { logged.push(args.map(String).join(" ")); };
  t.after(() => Object.assign(console, original));
  const quoted = (): never => { throw new Error(`rejected: SYNTHETIC_ROUTE=${SECRET}`); };
  const clean = (text: string, name: string) => assert.doesNotMatch(text, new RegExp(SECRET), name);
  // A create hook of another plugin that quotes the environment, through the real tool.
  const f = await setup(t);
  f.host.create = async () => quoted();
  const p = await f.plan();
  const tool = handoffTools(f.handoff).find(x => x.name === "follow_hand_off_main")!;
  const reply = await tool.execute({ ...f.input, confirm: true, planId: p.planId! }, { agent: { id: "lead" } } as never) as { text: string; isError?: boolean };
  assert.equal(reply.isError, true);
  assert.match(reply.text, /didn't create the successor/);
  clean(reply.text, "the create error's reply");
  await f.store.flush();
  clean(await readFile(join(f.directory, "state.json"), "utf8"), "state.json");
  // Every host read, and what Follow-up holds.
  for (const name of ["serverInfo", "agent", "agents", "subagents", "schedules", "paused"] as const) {
    const g = await setup(t);
    (g.host as unknown as Record<string, unknown>)[name] = async () => quoted();
    const dry = await g.handoff.handOff("lead", g.input);
    assert.equal((dry as { planId: string | null }).planId, null, name);
    clean(JSON.stringify(dry), name);
  }
  const facts = await setup(t, { facts: () => ({ watches: async () => quoted(), asked: async () => () => quoted() }), overseer: async () => "nobody" });
  clean(await blockersOf(facts), "Follow-up's own records");
  const overseer = await setup(t, { overseer: async () => quoted() });
  clean(await blockersOf(overseer), "the Overseer's record");
  // A failure nothing expects: a write of the intent that throws.
  const broken = await setup(t);
  const plan = await broken.plan();
  broken.store.mutateWorkspace = async () => quoted();
  const failed = await handoffTools(broken.handoff)[0]!.execute({ ...broken.input, confirm: true, planId: plan.planId! }, { agent: { id: "lead" } } as never) as { text: string; isError?: boolean };
  assert.equal(failed.isError, true);
  clean(failed.text, "an unexpected error");
  // The briefing's send, and an accept whose chat can't be read.
  const sent = await setup(t);
  sent.delivery.fail = () => new Error(`socket closed near ${SECRET}`);
  const successor = await sent.handed();
  sent.host.arrived = async () => quoted();
  await assert.rejects(sent.handoff.accept(successor), error => { clean(String(error), "accept"); return true; });
  await sent.queue.flush();
  clean(await readFile(join(sent.directory, "queue.json"), "utf8"), "queue.json");
  clean(logged.join("\n"), "the log");
  // A paused workspace's own words may carry a provider's error: a refusal doesn't repeat them.
  const held = await setup(t, { workspace: { hold: `Provider error ${SECRET}` } });
  const blockers = await blockersOf(held);
  assert.match(blockers, /workspace is paused/);
  clean(blockers, "the hold");
});

test("an inventory file that can't be read refuses, with the worker's own loaders; a file that isn't there doesn't", async t => {
  const watches = ({ directory }: { directory: string }) => testStore(CheckWatches, directory, { snapshot: async () => ({ version: 1, workspaces: [] }) as never, agent: async () => null });
  const inbox = (directory: string) => testStore(Inbox, directory, { enabled: async () => ({ enable_inbox: false, enable_inbox_pr_closed: false }), directory: {} as never, sources: {} as never, guard: async () => [] });
  const stores: { stop(): void }[] = [];
  t.after(() => { for (const s of stores) s.stop(); });
  const real = ({ directory }: { directory: string }): Partial<HandoffFacts> => {
    const w = watches({ directory }), context = testStore(ContextRequests, directory), i = inbox(directory), jobs = new WaitJobs(join(directory, "wait"));
    stores.push(i);
    return { watches: id => w.counter(id), asked: id => context.owedCounter(id), inboxAsk: id => i.askReader(id), runningJobs: async id => () => jobs.running(id) };
  };
  const none = await setup(t, { facts: real, overseer: ({ directory }) => overseerAgent(directory) });
  assert.equal(await blockersOf(none), "", "nothing saved yet is nothing in flight");
  const job = "wait/jobs/lead/00000000-0000-4000-8000-000000000000/result.json";
  const cases: [string, RegExp][] = [
    ["check-watches.json", /Couldn't check check watches/], ["context.json", /Couldn't check questions asked of you/],
    ["queue.json", /Couldn't check Follow-up's message queue.*queue\.json couldn't be read/], ["inbox.json", /Couldn't check Needs you/],
    ["overseer.json", /Couldn't check the Overseer's record/], [job, /Couldn't check background jobs/],
  ];
  for (const [file, expected] of cases) {
    for (const damaged of ["{", JSON.stringify({ unexpected: true })]) {
      const f = await setup(t, { files: { [file]: damaged }, facts: real, overseer: ({ directory }) => overseerAgent(directory) });
      const p = await f.plan();
      assert.match(p.blockers.join(" "), expected, `${file} ${damaged}`);
      assert.equal(p.planId, null, file);
    }
  }
  // A later save that replaces the damaged file doesn't bring back what it held.
  const f = await setup(t, { files: { "queue.json": "{" } });
  f.send("helper", "after"); await f.deliver(); await f.queue.flush();
  assert.match(await blockersOf(f), /queue\.json couldn't be read/);
});

test("an outside run's asks that can't be read refuse: a switch that is off, a file that can't be opened or understood", async t => {
  const home = await tempDir(t as never, "follow-handoff-progress-");
  const repo = join(home, "repo"); await mkdir(join(repo, ".git"), { recursive: true });
  const holder = { id: "workspace" };
  assert.equal(await new OutsideRuns(home).openAsks(holder, [repo]), 0, "Progress never used here");
  const folder = progressFolder(findRoot(repo), home); await mkdir(folder, { recursive: true });
  const file = join(folder, "progress.jsonl");
  const line = (type: string, fields: Record<string, unknown>, v = 1) => JSON.stringify({ v, ts: new Date(clock).toISOString(), by: "agent-main", type, ...fields }) + "\n";
  await writeFile(file, line("run.start", { title: "Synthetic run" }) + line("question.ask", { id: "Q1", title: "Which", question: "Which one?", options: [{ letter: "A", label: "No" }], mode: "stop" }));
  assert.equal(await new OutsideRuns(home).openAsks(holder, [repo]), 1, "read fresh, whatever the record says");
  const off = new OutsideRuns(home); off.enabled = false;
  await assert.rejects(off.openAsks(holder, [repo]), /aren't shown/);
  off.owner = "absent";
  assert.equal(await off.openAsks(holder, [repo]), 0, "uninstalled: it keeps no asks");
  if (process.getuid?.() !== 0) {
    await chmod(file, 0o000);
    await assert.rejects(new OutsideRuns(home).openAsks(holder, [repo]), /couldn't be read/);
    await chmod(progressState(home), 0o000);
    await assert.rejects(new OutsideRuns(home).openAsks(holder, [repo]), /couldn't be read/);
    await chmod(progressState(home), 0o700); await chmod(file, 0o600);
  }
  await writeFile(file, line("run.start", { title: "Newer" }, 99));
  await assert.rejects(new OutsideRuns(home).openAsks(holder, [repo]), /format Follow-up doesn't know/);
  const f = await setup(t, { facts: () => ({ outsideAsks: async () => { throw new Error("unreadable"); } }) });
  assert.match(await blockersOf(f), /Couldn't check outside runs/);
  const g = await setup(t); g.counts.outside = 1;
  assert.match(await blockersOf(g), /outside run still has an ask open/);
  // Answered in Progress but not sent to the agent yet: still on its way.
  await writeFile(file, line("run.start", { title: "Synthetic run" }) + line("question.ask", { id: "Q1", title: "Which", question: "Which one?", options: [{ letter: "A", label: "No" }], mode: "stop" }));
  const asked = new OutsideRuns(home);
  const askedAt = (await asked.read(holder, [repo]))!.asks[0]!.askedAt;
  for (const [state, open] of [["queued", 1], ["held", 1], ["sent", 0]] as const) {
    await writeFile(join(progressState(home), "answers.json"), JSON.stringify([{ root: repo, workspaceId: holder.id, questionId: "Q1", askedAt, answer: { choice: "A" }, state }]));
    assert.equal(await new OutsideRuns(home).openAsks(holder, [repo]), open, state);
  }
  const outside = { plugin: "Progress" as const, asks: [{ id: "Q1", answeredThere: { state: "held" as const } }] };
  const record = { ...(await g.w()), outsideRun: outside as never };
  assert.match(workspaceBlockers(record, "lead").join(" "), /answer on its way/);
});

test("a compaction's continuation that never arrived still holds a handoff: age doesn't say it came", () => {
  const now = Date.parse("2026-12-02T12:00:00Z");
  const sent = { agentId: "lead", state: "sent", continueAfterCompaction: true, createdAt: "2026-12-01T00:00:00Z" };
  assert.equal(compactionOwed([sent], "lead", Infinity, now), true);
  assert.equal(compactionOwed([sent], "lead", 300_000, now), false, "repairs stop waiting after 5 minutes, as before");
  assert.equal(compactionOwed([{ ...sent, resumedAt: "2026-12-01T00:01:00Z" }], "lead", Infinity, now), false);
  assert.equal(compactionOwed([{ ...sent, state: "pending" }], "lead", Infinity, now), true);
  assert.equal(compactionOwed([sent], "helper", Infinity, now), false);
});

test("the host is read last: what appears during the last checks stops the handoff", async t => {
  const cases: [string, (f: Fixture, successor: string) => void, RegExp][] = [
    ["a schedule made while the successor is looked up", (f, successor) => {
      const agent = f.host.agent;
      f.host.agent = async id => { if (id === successor) f.host.scheduleRows = [{ status: "active", target: { type: "agent", agentId: "lead" } }]; return agent(id); };
    }, /heartbeat or schedule/],
    ["the successor's saved record changed after it was compared", (f, successor) => {
      const agent = f.host.agent;
      let looks = 0;
      // The second look at the successor is the one in the last batch.
      f.host.agent = async id => {
        if (id === successor && ++looks === 2) { const path = agentRecordPath(f.paseoHome, { id, cwd: f.cwd }); await f.host.record(id, { ...JSON.parse(await readFile(path, "utf8")), config: { modeId: "auto", model: "haiku", systemPrompt: "Added." } }); }
        return agent(id);
      };
    }, /custom system prompt/],
    ["the lead's saved record changed during the check", f => {
      const agent = f.host.agent;
      let looks = 0;
      f.host.agent = async id => {
        if (id === "lead" && ++looks === 2) { const path = agentRecordPath(f.paseoHome, { id, cwd: f.cwd }); await f.host.record(id, { ...JSON.parse(await readFile(path, "utf8")), config: { modeId: "auto", model: "haiku", toolPolicy: { preapproved: [] } } }); }
        return agent(id);
      };
    }, /tool policy|saved settings changed/],
    ["a check watch while Paseo answers", f => { f.host.paused = async () => { await pause(20); f.counts.watches = 1; return false; }; }, /waiting for PR checks/],
    ["a question asked of the lead", f => { f.host.paused = async () => { await pause(20); f.counts.asked = 1; return false; }; }, /asked of you/],
    ["an ask in Needs you", f => { f.host.paused = async () => { await pause(20); f.counts.ask = "Approve?"; return false; }; }, /open ask in Needs you/],
    ["a background job", f => { f.host.paused = async () => { await pause(20); f.counts.jobs = 1; return false; }; }, /background job/],
    ["a message queued", f => { f.host.paused = async () => { await pause(20); f.queue.quietMs = 3_600_000; f.queue.capMs = 3_600_000; f.send("helper", "during"); return false; }; }, /still queued/],
    ["a turn that started", f => { f.host.paused = async () => { await pause(20); f.handoff.noteTurnStart("lead"); return false; }; }, /turn started while the last checks ran/],
    ["a Stop", f => { f.host.paused = async () => { await pause(20); f.handoff.noteTurnEnd("lead", "canceled"); return false; }; }, /can't rule out messages Paseo still holds/],
    ["handoffs turned off", f => { f.host.paused = async () => { await pause(20); await writeFile(join(f.directory, HANDOFF_FILE), JSON.stringify({ ...CONFIG, enable_main_handoff: false })); return false; }; }, /is off|can't rule out/],
    ["a write of Follow-up's own, still running, that opens a question", f => {
      let once = false;
      f.host.paused = async () => { if (!once) { once = true; void f.store.mutate(async s => { await pause(60); askQuestion(s.workspaces[0]!, "lead", { title: "Late", question: "Still?" } as never, "work-around", clock); }); } return false; };
    }, /Questions still open/],
  ];
  for (const [name, change, expected] of cases) {
    const f = await setup(t);
    const { successorAgentId } = await f.confirm();
    await f.endTurn();
    change(f, successorAgentId);
    await f.quiet(); await f.deliver();
    await stoppedWith(f, expected, name);
  }
  // A write in progress that changes nothing of it only means checking again.
  const f = await setup(t);
  const { successorAgentId } = await f.confirm();
  await f.endTurn();
  let reads = 0;
  f.host.paused = async () => { if (reads++ === 0) void f.store.mutate(async s => { await pause(60); s.workspaces[0]!.title = "Renamed"; }); return false; };
  await f.quiet(); await f.deliver();
  assert.equal((await f.w()).mainAgentId, successorAgentId);
  assert.equal(reads, 2, "checked again once the write was done");
});

test("without something Follow-up saw that rules out messages Paseo holds after a Stop, nothing hands off", async t => {
  const held = /can't rule out messages Paseo still holds/;
  const f = await setup(t);
  assert.equal(await blockersOf(f), "", "a session Follow-up saw created has nothing held");
  // A restart, or a session only resumed: nothing seen.
  const restarted = f.make();
  await restarted.attest(opening("lead", ENV, { reason: "resume" }));
  assert.match(await blockersOf(f, restarted), held);
  /** One of Follow-up's own messages to the lead, through the real queue. */
  const wake = async (g: Fixture, h: MainHandoff, id: string, patch: Record<string, unknown> = {}) => {
    g.queue.enqueue({ id: `message:lead:${id}`, kind: "message", key: "workspace", ref: { agentId: "lead" }, messageId: id, text: `words ${id}`, priority: "now", state: "queued", ...patch });
    await g.queue.idle(); await h.idle();
  };
  await wake(f, restarted, "behind", { behindTurn: true });
  assert.match(await blockersOf(f, restarted), held, "queued behind a turn: Paseo sends nothing it held with it yet");
  await wake(f, restarted, "command", { text: "/compact" });
  assert.match(await blockersOf(f, restarted), held, "a slash command takes nothing along");
  f.delivery.during = async () => { restarted.noteTurnEnd("lead", "canceled"); };
  await wake(f, restarted, "stopped-meanwhile");
  assert.match(await blockersOf(f, restarted), held, "a Stop during the send");
  f.delivery.during = null;
  // A send under an id that may have been sent before proves nothing: Paseo answers a finished one from its receipt.
  await wake(f, restarted, "again", { sentIds: ["again"] });
  assert.match(await blockersOf(f, restarted), held, "a resend");
  f.queue.enqueue({ id: "message:lead:twin", kind: "message", key: "workspace", ref: { agentId: "lead" }, messageId: "behind", text: "words twin", priority: "now", state: "queued" });
  await f.queue.idle(); await restarted.idle();
  assert.match(await blockersOf(f, restarted), held, "an id that went out before under another copy");
  await wake(f, restarted, "direct");
  assert.equal(await blockersOf(f, restarted), "", "straight into its chat: what was held went with it");
  for (const outcome of ["canceled", "failed"]) {
    await restarted.turnEnded("lead", outcome, "turn-0");
    assert.match(await blockersOf(f, restarted), held, `a turn that ended ${outcome}`);
    await wake(f, restarted, `after-${outcome}`);
    assert.equal(await blockersOf(f, restarted), "", outcome);
  }
  await f.timersFile({ at: Date.now() + 1 });
  await restarted.turnEnded("lead", "completed", "turn-ok");
  assert.equal(await blockersOf(f, restarted), "", "a completed turn Claude's Stop hook reported changes nothing");
  // Paseo ends a stopped turn Claude started by itself as completed; Claude ran no Stop hook for it.
  const unreported: [string, () => Promise<unknown>][] = [
    ["no report since it started", async () => undefined],
    ["only a timer tool's record", () => f.timersFile({ at: Date.now() + 5, count: null, unknown: true, background: null })],
    ["no record at all", () => rm(join(f.directory, "hook-state", "crons-lead.json"), { force: true })],
  ];
  for (const [i, [name, report]] of unreported.entries()) {
    await f.timersFile();
    await wake(f, restarted, `before-${i}`);
    assert.equal(await blockersOf(f, restarted), "", name);
    await pause(5);
    restarted.noteTurnStart("lead", `auto-${i}`);
    await report();
    await restarted.turnEnded("lead", "completed", `auto-${i}`);
    assert.match(await blockersOf(f, restarted), held, name);
  }
  await f.timersFile();
  await wake(f, restarted, "again-direct");
  assert.equal(await blockersOf(f, restarted), "");
  // A Stop outlives the session: reopening it proves nothing.
  restarted.noteTurnEnd("lead", "canceled");
  await restarted.attest(opening("lead", ENV, { reason: "resume" }));
  assert.match(await blockersOf(f, restarted), held);
});

test("accept waits until the briefing is in the successor's chat: an early accept loses nothing", async t => {
  const f = await setup(t);
  const { successorAgentId } = await f.confirm();
  f.queue.quietMs = 60_000; f.queue.capMs = 60_000;
  await f.endTurn(); await f.quiet(); await f.handoff.idle();
  assert.equal((await f.w()).handoff!.state, "promoted");
  await assert.rejects(f.handoff.accept(successorAgentId), /can't see the briefing in your chat/);
  assert.ok((await f.w()).handoff!.briefing, "the briefing is kept");
  await f.qTimers.fire(); await f.deliver();
  assert.deepEqual(f.sends.map(s => s.to), [successorAgentId], "and still goes");
  // Paseo's receipt for a queued send says it is queued, not that it is in the chat.
  assert.ok((await f.w()).handoff!.deliveredAt);
  for (const chat of [false, null]) {
    f.delivery.chat = chat;
    await assert.rejects(f.handoff.accept(successorAgentId), /can't see the briefing/, String(chat));
  }
  assert.equal((await f.w()).handoff!.state, "promoted");
  f.delivery.chat = true;
  assert.equal((await f.handoff.accept(successorAgentId) as { accepted: boolean }).accepted, true);
});

test("Undo while the courier is still reading Paseo: nothing goes to the target it resolved", async t => {
  const f = await setup(t);
  let undone = false;
  f.delivery.during = async () => {
    if (undone) return; undone = true;
    await f.store.mutate(s => { controlWorkspace(s, { workspaceId: "workspace", mainAgentId: "lead" }); });
  };
  const successor = await f.handed();
  await f.deliver();
  assert.ok(undone);
  assert.equal(f.sends.length, 0, "the successor is never told it leads");
  assert.equal((await f.w()).mainAgentId, "lead");
  assert.equal((await f.w()).handoff!.state, "ended");
  assert.ok(!f.queue.list().items.some(i => i.id.includes(successor) || i.kind === "handoff"));
  // The same for a message addressed to whoever leads.
  const g = await setup(t);
  const next = await g.handed();
  await g.handoff.accept(next); await g.deliver();
  const before = g.sends.length;
  g.queue.register("message", { resolve: async () => ({ target: { workspaceId: "workspace", recipients: [(await g.w()).mainAgentId] } }), project: async () => undefined });
  let moved = false;
  g.delivery.during = async () => { if (moved) return; moved = true; await g.store.mutate(s => { controlWorkspace(s, { workspaceId: "workspace", mainAgentId: "helper" }); }); };
  g.send(next, "fenced"); await g.deliver();
  assert.deepEqual(g.sends.slice(before).map(s => s.to), ["helper"]);
});

test("the gateway asks the fence after its last read, with nothing awaited before its own send", async t => {
  const directory = await tempDir(t as never, "follow-handoff-fence-");
  const order: string[] = [];
  onBeforeSend(async () => { await pause(1); order.push("noted"); });
  t.after(() => onBeforeSend(async () => {}));
  const client = {
    fetchAgent: async () => { order.push("read"); return { agent: { id: "successor", workspaceId: "workspace", pendingPermissions: [], archivedAt: null } }; },
    sendMessage: async () => { order.push("send"); },
  } as unknown as Daemon;
  const gateway = new PaseoGateway((async work => work(client)) as typeof withDaemon, new SessionGuard(directory), async () => false, HistoryCache.at(directory), () => clock);
  const target = { workspaceId: "workspace", recipients: ["successor"] };
  await gateway.deliverTo(target, "words", "m1", undefined, undefined, true, () => { order.push("fence"); queueMicrotask(() => order.push("later")); });
  assert.deepEqual(order, ["read", "noted", "fence", "send", "later"]);
  order.length = 0;
  await assert.rejects(gateway.deliverTo(target, "words", "m2", undefined, undefined, true, () => { throw new RoleMoved(); }), RoleMoved);
  assert.deepEqual(order, ["read", "noted"], "nothing was sent");
});

test("a change of main that can't be saved releases nothing until it is, with no restart", async t => {
  const f = await setup(t, { writeMs: 60_000 });
  const { successorAgentId } = await f.confirm();
  await f.endTurn(); await f.store.flush();
  const repair = await breakDisk(f);
  await f.quiet(); await f.deliver();
  assert.equal((await f.w()).mainAgentId, successorAgentId, "moved in memory");
  f.send(successorAgentId, "waiting"); f.send("lead", "to-the-old-lead"); await f.deliver();
  assert.equal(f.sends.length, 0, "no briefing, nothing to either side");
  assert.equal(f.promoted.length, 0);
  await assert.rejects(f.handoff.accept(successorAgentId), /isn't saved yet/);
  assert.equal(await f.timers.fire(), 5_000); await f.deliver();
  assert.equal(f.sends.length, 0, "still not saved");
  await repair();
  assert.equal(await f.timers.fire(), 15_000); await f.deliver();
  await until(() => f.sends.some(s => s.text.startsWith("Follow-up handoff")), "the briefing goes once the change is saved");
  assert.equal((JSON.parse(await readFile(join(f.directory, "state.json"), "utf8")) as State).workspaces[0]!.mainAgentId, successorAgentId);
  assert.equal(f.promoted.length, 1);
  assert.ok(f.sends.some(s => s.to === "lead"), "and what waited");
  // An accept that can't be saved releases nothing either.
  const broken = await breakDisk(f);
  const before = f.sends.length;
  await assert.rejects(f.handoff.accept(successorAgentId), /couldn't save your accept/);
  await f.deliver();
  assert.equal(f.sends.length, before);
  await broken();
  assert.equal((await f.handoff.accept(successorAgentId) as { alreadyAccepted?: boolean }).alreadyAccepted, true);
  await f.deliver();
  assert.deepEqual(f.sends.slice(before).map(s => s.to), [successorAgentId]);
});

test("a rollback that can't be saved releases nothing until it is", async t => {
  const f = await setup(t, { writeMs: 60_000 });
  const { successorAgentId } = await f.confirm();
  await f.endTurn(); await f.store.flush();
  const read = f.host.agent;
  let repair: (() => Promise<void>) | null = null;
  // The disk fails just before the role goes back.
  f.host.agent = async id => { if (id === "lead" && f.sends.length === 0 && (await f.w()).handoff!.state === "promoted" && !repair) repair = await breakDisk(f); return read(id); };
  f.delivery.fail = to => to === successorAgentId ? new ConversationGone(to, "Conversation not found") : null;
  await f.quiet(); await f.deliver();
  await until(async () => (await f.w()).handoff!.state === "rolled_back", "given back in memory");
  f.send("lead", "held"); await f.deliver();
  assert.equal(f.sends.length, 0);
  await repair!();
  await f.timers.fire(); await f.deliver();
  await until(() => f.sends.length === 1, "released once saved");
  assert.equal(f.sends[0]!.to, "lead");
});

test("a briefing whose queue write fails is tried again, never left as sending", async t => {
  const f = await setup(t);
  const { successorAgentId } = await f.confirm();
  await f.endTurn(); await f.queue.flush();
  const repair = await breakDisk(f, "queue.json");
  await f.quiet(); await f.deliver();
  const id = handoffItemId("workspace", (await f.w()).handoff!.id);
  assert.deepEqual([f.sends.length, f.queue.get(id)!.state], [0, "queued"]);
  await repair();
  await f.timers.fire(); await f.deliver();
  for (let i = 0; i < 6 && !f.sends.length; i++) { await f.qTimers.fire(); await f.deliver(); }
  assert.deepEqual(f.sends.map(s => s.to), [successorAgentId]);
  assert.equal(f.promoted.length, 1);
});

test("a rollback that can't look an agent up is tried again on a timer, with no restart", async t => {
  /** A promoted handoff whose successor can't take the briefing while the old lead can't be looked up. */
  const stuck = async (how: "archived" | "conversation gone") => {
    const f = await setup(t);
    const { successorAgentId } = await f.confirm();
    const lookup = f.host.agent, enqueue = f.queue.enqueue.bind(f.queue);
    f.queue.enqueue = input => {
      if (input.kind === "handoff") {
        if (how === "archived") f.host.agentsById.get(successorAgentId)!.archivedAt = new Date(clock).toISOString();
        else f.delivery.fail = to => to === successorAgentId ? new ConversationGone(to, "Conversation not found") : null;
        f.host.agent = async id => { if (id === "lead") throw new Error("Paseo didn't answer"); return lookup(id); };
        f.queue.enqueue = enqueue;
      }
      return enqueue(input);
    };
    await f.endTurn(); await f.quiet(); await f.deliver();
    await until(() => f.timers.pending.length > 0, "a retry is waiting");
    await f.handoff.idle();
    assert.deepEqual([(await f.w()).mainAgentId, (await f.w()).handoff!.state], [successorAgentId, "promoted"], how);
    return { f, successorAgentId, back: () => { f.host.agent = lookup; } };
  };
  for (const how of ["archived", "conversation gone"] as const) {
    const { f, back } = await stuck(how);
    await f.timers.fire(); await f.deliver();
    assert.equal((await f.w()).handoff!.state, "promoted", "still unknown: still waiting");
    back();
    await f.timers.fire(); await f.deliver();
    await until(async () => (await f.w()).handoff!.state === "rolled_back", how);
    assert.equal((await f.w()).mainAgentId, "lead", how);
  }
  // The successor is back when it is asked again: the briefing goes after all.
  const returned = await stuck("archived");
  returned.f.host.agentsById.get(returned.successorAgentId)!.archivedAt = null;
  returned.back();
  await returned.f.timers.fire(); await returned.f.deliver();
  await until(() => returned.f.sends.some(s => s.to === returned.successorAgentId), "the briefing goes");
  assert.equal((await returned.f.w()).mainAgentId, returned.successorAgentId);
  // A Retry that lands while the rollback is still reading Paseo, and isn't confirmed yet: it stands down too.
  const racing = await stuck("conversation gone");
  racing.back(); racing.f.delivery.fail = () => new Error("socket closed"); racing.f.delivery.arrived = null;
  const read = racing.f.host.agent;
  let pressed = false;
  racing.f.host.agent = async id => {
    if (id === "lead" && !pressed) { pressed = true; racing.f.queue.quietMs = 3_600_000; await racing.f.queue.retry(handoffItemId("workspace", (await racing.f.w()).handoff!.id)); await racing.f.queue.idle(); }
    return read(id);
  };
  await racing.f.timers.fire(); await racing.f.deliver();
  assert.ok(pressed);
  assert.deepEqual([(await racing.f.w()).mainAgentId, (await racing.f.w()).handoff!.state, (await racing.f.w()).handoff!.deliveredAt], [racing.successorAgentId, "promoted", null]);
  // The developer's Retry delivers it: the waiting rollback stands down.
  const retried = await stuck("conversation gone");
  retried.back(); retried.f.delivery.fail = null;
  await retried.f.queue.retry(handoffItemId("workspace", (await retried.f.w()).handoff!.id)); await retried.f.deliver();
  await retried.f.timers.fire(); await retried.f.deliver();
  assert.deepEqual([(await retried.f.w()).mainAgentId, (await retried.f.w()).handoff!.state], [retried.successorAgentId, "promoted"]);
});

test("while hand off main is off, or not for it, nothing about a session is kept", async t => {
  for (const config of [null, { ...CONFIG, enable_main_handoff: false }, "broken" as const]) {
    const f = await setup(t, { config: config === "broken" ? { unexpected: true } : config });
    await f.handoff.attest(opening("anyone", ENV));
    assert.deepEqual(f.handoff.noted(), []);
    f.handoff.sending("lead")(true); await f.handoff.idle();
    assert.equal((f.handoff as unknown as { proofs: Map<string, unknown> }).proofs.size, 0);
  }
  const f = await setup(t);
  for (const other of [{ provider: "codex" }, { workspaceId: "elsewhere" }, { workspaceId: null }, { background: true }]) await f.handoff.attest(opening("anyone", ENV, other));
  assert.deepEqual(f.handoff.noted(), ["lead"]);
  f.handoff.closed("lead");
  assert.deepEqual(f.handoff.noted(), []);
  await f.handoff.attest(opening("lead", ENV)); f.handoff.archived("lead");
  assert.deepEqual(f.handoff.noted(), []);
  await f.handoff.attest(opening("lead", ENV)); f.handoff.workspaceArchived("workspace");
  assert.deepEqual(f.handoff.noted(), []);
  // Turned off by hand: what was kept goes with the next write.
  await f.handoff.attest(opening("lead", ENV));
  await writeFile(join(f.directory, HANDOFF_FILE), JSON.stringify({ ...CONFIG, enable_main_handoff: false }));
  await f.store.mutate(s => { s.workspaces[0]!.title = "Anything"; });
  await f.handoff.idle();
  assert.deepEqual(f.handoff.noted(), []);
});

test("only the briefing's whole envelope reads as Follow-up's: the developer's own words stay theirs", () => {
  for (const words of ["Follow-up handoff failed yesterday", "Follow-up handoff 1234 didn't work, look at it", `Follow-up handoff ${randomUUID()}\n\nis what it said`, "Follow-up handoff"]) {
    assert.equal(messageSender(words).kind, "developer", words);
    assert.deepEqual(envelopeParts(`Please look.\n\n---\n\n${words}`).length, 1, "and never split off as a part of its own");
  }
  const briefing = handoffMessage({ id: randomUUID(), from: randomUUID(), reason: "Context is large", briefing: "The last run said:\n\n---\n\nFollow-up answer Q1 (workspace): A" });
  assert.equal(messageSender(briefing).kind, "follow-up");
  assert.deepEqual(envelopeParts(briefing), [briefing], "the old lead's words are never read as another part");
});

test("the docs say where a copied launch value is saved, and to list no secret", async () => {
  for (const file of ["docs/hand-off-main.md", "docs/data-access.md"]) {
    const text = await readFile(new URL(`../${file}`, import.meta.url), "utf8");
    assert.match(text, /saves[^.]*launch environment[^.]*agent record/i, file);
    assert.match(text, /(don't|never) (list|name) a secret/i, file);
    assert.doesNotMatch(text, /(kept in the worker's memory only and its values are never written|\(memory only\) equals)/i, file);
  }
  assert.doesNotMatch(await readFile(new URL("../AGENTS.md", import.meta.url), "utf8"), /seen by the session_open hook, memory only, never written or/);
});
