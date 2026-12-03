import { randomUUID, createHash } from "node:crypto";
import type { Workspace, State } from "../shared/model";
import {
  HANDOFF_FEATURES, HANDOFF_HOLD, HANDOFF_PASEO_VERSIONS, HANDOFF_QUIET_MS, handoffMessage, isSuperseded, pendingCandidate, profileBlockers,
  restore, sameValue, successorDifferences, supersede, workspaceBlockers, type AgentRecord, type Handoff, type HandoffAgent,
} from "../shared/handoff";
import type { QueueItem } from "../shared/queue";
import { recoveryBatch } from "../shared/follow-up";
import { turnIdOf } from "../shared/status";
import { isRecovery } from "../shared/legacy";
import { isOverseerAgent } from "../shared/overseer";
import { setMainAgent } from "./discovery";
import { realTimers, stableMessageId, type Timers } from "./delivery";
import type { MessageQueue, QueueGuard, Resolution, Target } from "./message-queue";
import type { Store } from "./store";
import { changeRequestWatches, durableTimers, finishCallbacks, readAgentRecord, readHandoffConfig, sessionTimers } from "./handoff-files";

/** What a handoff asks Paseo, all fresh reads (server/daemon.ts PaseoGateway.handoffHost). Every method throws when it can't know. */
export interface HandoffHost {
  serverInfo(): Promise<{ version?: unknown; features?: unknown } | null | undefined>;
  /** Null: Paseo doesn't know the agent. */
  agent(id: string): Promise<HandoffAgent | null>;
  agents(): Promise<HandoffAgent[]>;
  subagents(id: string): Promise<{ status: string }[]>;
  /** Paseo's schedules, heartbeats included (the raw scheduleList reply). */
  schedules(): Promise<unknown>;
  create(options: SuccessorOptions): Promise<unknown>;
  /** Session Guard or a compaction holds one of the agent's sessions. */
  paused(agentId: string): Promise<boolean>;
}
export type SuccessorOptions = { agentId: string; idempotencyKey: string; workspaceId: string; cwd: string; provider: "claude"; modeId: string; model?: string; thinkingOptionId?: string; title?: string; env: Record<string, string> };

/** What Follow-up itself holds for one agent. */
export interface HandoffFacts {
  watches(agentId: string): Promise<number>;
  asked(agentId: string): Promise<number>;
  /** The agent's open ask or permission prompt in Needs you, or null. */
  inboxAsk(agentId: string): Promise<string | null>;
  runningJobs(agentId: string): Promise<number>;
}

export type HandoffDeps = {
  directory: string;
  paseoHome: string;
  store: Pick<Store, "snapshot" | "mutate" | "mutateWorkspace" | "flush">;
  host: HandoffHost;
  facts: HandoffFacts;
  overseerAgentId(): Promise<string | null>;
  /** After the role moved: Follow-up's own follow-ups (the old lead's finish flag, a workspace read). */
  promoted?(workspaceId: string, from: string, successor: string): Promise<void>;
  now?: () => number;
  timers?: Timers;
  quietMs?: number;
  /** How long a just-created successor's saved record and snapshot are waited for. */
  settleReadMs?: number;
};

const PLAN_MS = 2 * 60_000;
const SUCCESSOR_GONE = "The successor is gone, so it never got the briefing.";
const SUCCESSOR_LOST = "The successor's conversation is gone.";
export const handoffItemId = (workspaceId: string, handoffId: string) => `handoff:${workspaceId}:${handoffId}`;
const message = (error: unknown) => error instanceof Error ? error.message : String(error);
const running = (status: string) => status === "running" || status === "initializing";
/** Queue kinds whose recipient is "whoever leads": a lead that handed the role on is redirected to the current main. */
const FOLLOWS_ROLE = new Set(["answer", "brief", "repair", "recovery", "scheduled"]);

type Input = { briefing: string; reason: string; confirm?: boolean; planId?: string };
type Checked = { blockers: string[]; workspace: Workspace | null; record: AgentRecord | null; agent: HandoffAgent | null; env: Record<string, string> | null; allowed: string[] };
type Predecessor = Parameters<typeof successorDifferences>[0];
type Plan = { caller: string; workspaceId: string; operation: "hand_off_main"; generation: number; digest: string; expires: number };

/**
 * Hand off main (docs/hand-off-main.md). The caller's id is always the daemon's (a native tool's context), never an
 * argument. The first version moves nothing that is in flight: it refuses instead. In order:
 *
 * 1. `hand_off_main` (dry run, then confirm) re-reads the caller, writes one intent to disk (successor id, creation key,
 *    inputs without environment values), creates the successor with no prompt, and reads it back.
 * 2. The role moves only after that turn ends and the old lead stays idle for HANDOFF_QUIET_MS, with every check run
 *    again: only then can a message Paseo held behind the turn, or a session timer, be ruled out.
 * 3. The briefing is queued as its own envelope; other Follow-up messages to the successor wait for `accept_handoff`.
 *
 * Nothing is ever archived, cancelled or interrupted.
 */
export class MainHandoff {
  /** Launch environment per agent, as this worker's session_open hook saw it. Memory only: never written, logged or returned. */
  private env = new Map<string, Record<string, string>>();
  private plans = new Map<string, Plan>();
  private lanes = new Map<string, Promise<unknown>>();
  private waiting = new Map<string, unknown>();
  private held = new Set<string>();
  private queue: MessageQueue | null = null;
  private running = new Set<Promise<unknown>>();
  private stopped = false;
  constructor(private deps: HandoffDeps) {}
  private now(): number { return (this.deps.now ?? Date.now)(); }
  private get timers(): Timers { return this.deps.timers ?? realTimers; }
  private iso(): string { return new Date(this.now()).toISOString(); }

  // ---- what the worker tells it -----------------------------------------------------------------------------------

  /** session_open, before anything else touches the request: the environment Paseo launches this session with. */
  attest(agentId: string, env: Record<string, string> | undefined): void { this.env.set(agentId, { ...env }); }

  /**
   * Whether this Claude session gets the two tools. Off unless the developer's file names its workspace; a successor
   * that still owes its accept keeps them even if handoffs were turned off since, or it could never take its messages.
   */
  async offered(provider: string, workspaceId: string | null, agentId: string): Promise<boolean> {
    if (provider !== "claude" || !workspaceId) return false;
    const h = (await this.deps.store.snapshot()).workspaces.find(w => w.id === workspaceId)?.handoff;
    if (h?.state === "promoted" && h.successor === agentId) return true;
    const { config, problem } = await readHandoffConfig(this.deps.directory);
    if (problem) console.warn(`[follow-up] hand off main is off: ${problem}`);
    return !!config?.enable_main_handoff && config.workspaces.includes(workspaceId);
  }

  turnStarted(agentId: string, turnId: string | null): Promise<void> {
    return this.track((async () => {
      for (const w of (await this.deps.store.snapshot()).workspaces) {
        const h = w.handoff;
        if (!h || h.state !== "verified") continue;
        if (h.from === agentId && !(turnId && turnId === h.turnId)) await this.stop(w.id, h.id, "A new turn started before the role moved.");
        else if (h.successor === agentId) await this.stop(w.id, h.id, "The successor was prompted before the role moved.");
      }
    })());
  }

  turnEnded(agentId: string, outcome: string, turnId: string | null): Promise<void> {
    return this.track((async () => {
      for (const w of (await this.deps.store.snapshot()).workspaces) {
        const h = w.handoff;
        if (!h || h.from !== agentId) continue;
        // The call that makes the successor is part of the turn, so a turn that ends first was cut short.
        if (h.state === "creating") await this.stop(w.id, h.id, "The turn that asked ended before the successor was ready.");
        if (h.state !== "verified") continue;
        if (outcome !== "completed") await this.stop(w.id, h.id, "The turn that asked didn't complete.");
        else if (!h.turnId || turnId !== h.turnId) await this.stop(w.id, h.id, "A different turn ended than the one that asked.");
        else this.arm(w.id, h.id, this.now());
      }
    })());
  }

  /** Worker start: nothing observed the old lead while the worker was down, so an unmoved role stays where it is. */
  async recover(): Promise<void> {
    for (const w of (await this.deps.store.snapshot()).workspaces) {
      const h = w.handoff;
      if (!h) continue;
      if (h.state === "creating" || h.state === "verified") await this.stop(w.id, h.id, "Follow-up restarted before the role moved. Call hand_off_main again.");
      else if (h.state === "promoted" && !h.deliveredAt && h.briefing && this.queue) {
        // Only a live item counts: a settled copy in the queue's recent history sends nothing.
        const item = this.queue.list().items.find(i => i.id === handoffItemId(w.id, h.id));
        // No receipt and nothing queued: the send may have left, so the chat is read before any resend.
        if (!item) this.enqueueBriefing(w.id, h, true);
        else if (item.state === "failed" && item.gone) await this.rollback(w.id, h.id, SUCCESSOR_LOST);
      }
    }
    await this.observe(await this.deps.store.snapshot());
  }

  /** Every state write: a successor no longer held (accepted, undone, rolled back) frees what waited for it. */
  async observe(state: State): Promise<void> {
    const held = new Set(state.workspaces.flatMap(w => w.handoff?.state === "promoted" && w.mainAgentId === w.handoff.successor ? [w.handoff.id] : []));
    const freed = [...this.held].some(id => !held.has(id));
    this.held = held;
    if (freed) this.queue?.release(HANDOFF_HOLD);
  }

  async idle(): Promise<void> { while (this.running.size || this.lanes.size) await Promise.allSettled([...this.running, ...this.lanes.values()]); }
  close(): void { this.stopped = true; for (const handle of this.waiting.values()) this.timers.clear(handle); this.waiting.clear(); }

  // ---- hand_off_main ----------------------------------------------------------------------------------------------

  async handOff(caller: string, input: Input): Promise<Record<string, unknown>> {
    const digest = createHash("sha256").update(JSON.stringify([input.briefing, input.reason])).digest("hex");
    const checked = await this.check(caller, "request");
    const w = checked.workspace;
    if (!input.confirm) {
      const planId = checked.blockers.length || !w ? null : randomUUID();
      for (const [id, plan] of this.plans) if (plan.expires < this.now() || plan.caller === caller) this.plans.delete(id);
      if (planId) this.plans.set(planId, { caller, workspaceId: w!.id, operation: "hand_off_main", generation: w!.mainGeneration ?? 0, digest, expires: this.now() + PLAN_MS });
      return {
        dryRun: true, blockers: checked.blockers, planId,
        ...(planId ? { copies: this.describe(checked), next: "Call again with the same briefing and reason, confirm=true and this planId within 2 minutes. Nothing has changed yet." } : { next: "Nothing was changed. Each blocker has to clear first; this version moves nothing that is in flight." }),
      };
    }
    const plan = input.planId ? this.plans.get(input.planId) : undefined;
    if (!plan || plan.caller !== caller || plan.operation !== "hand_off_main" || plan.digest !== digest || plan.expires < this.now()) throw new Error("That plan isn't yours, has expired, or the briefing or reason changed. Run the dry run again.");
    this.plans.delete(input.planId!);
    return this.lane(plan.workspaceId, async () => {
      const now = await this.check(caller, "request");
      if (now.blockers.length || !now.workspace) throw new Error(`Nothing was changed: ${now.blockers.join(" ")}`);
      if (now.workspace.id !== plan.workspaceId || (now.workspace.mainGeneration ?? 0) !== plan.generation) throw new Error("The main agent changed since the dry run. Run it again.");
      return this.prepare(caller, input, now);
    });
  }

  /** Flushes the intent, makes (or finds) its one successor, reads it back, and leaves the role where it is. */
  private async prepare(caller: string, input: Input, c: Checked): Promise<Record<string, unknown>> {
    const w = c.workspace!, record = c.record!, env = c.env!;
    const turnId = turnIdOf(c.agent!.activeTurn);
    if (!turnId) throw new Error("Nothing was changed: Paseo didn't name your running turn.");
    const inputs: Handoff["inputs"] = {
      provider: "claude", cwd: record.cwd, title: record.title ?? null, modeId: record.config!.modeId!,
      model: record.config?.model ?? null, thinkingOptionId: record.config?.thinkingOptionId ?? null, envKeys: Object.keys(env).sort(),
    };
    // One successor per intent: an unfinished one for the same caller and inputs is picked up again.
    let intent: Handoff | null = null;
    const earlier = w.handoff && pendingCandidate(w) ? w.handoff : null;
    if (earlier) {
      const existing = await this.deps.host.agent(earlier.successor);
      const gone = !!existing?.archivedAt;
      if (!gone && earlier.from === caller && sameValue(earlier.inputs, inputs)) intent = earlier;
      else if (!gone && existing) throw new Error(`Nothing was changed: an earlier handoff left a successor (agent ${earlier.successor}) made with other settings. The developer can archive it; Follow-up never does.`);
    }
    const id = intent?.id ?? randomUUID();
    const successor = intent?.successor ?? randomUUID();
    const creationKey = intent?.creationKey ?? `follow-up-handoff:${id}`;
    const at = this.iso();
    await this.deps.store.mutateWorkspace(w.id, x => {
      const blockers = workspaceBlockers(x, caller);
      if (blockers.length || (x.mainGeneration ?? 0) !== (w.mainGeneration ?? 0)) throw new Error(`Nothing was changed: ${blockers.join(" ") || "the main agent changed."}`);
      // An abandoned successor of another intent is set aside for good.
      const old = pendingCandidate(x);
      if (old && old !== successor) supersede(x, old, x.handoff!.id, at);
      x.handoff = { id, from: caller, successor, creationKey, inputs, state: "creating", generation: x.mainGeneration ?? 0, reason: input.reason, briefing: input.briefing, turnId, deliveredAt: null, note: null, at: intent?.at ?? at, updatedAt: at };
    });
    try {
      await this.deps.store.flush();
      if (!await this.deps.host.agent(successor)) {
        try {
          await this.deps.host.create({ agentId: successor, idempotencyKey: creationKey, workspaceId: w.id, cwd: inputs.cwd, provider: "claude", modeId: inputs.modeId,
            ...(inputs.model ? { model: inputs.model } : {}), ...(inputs.thinkingOptionId ? { thinkingOptionId: inputs.thinkingOptionId } : {}), ...(inputs.title ? { title: inputs.title } : {}), env: { ...env } });
        } catch (error) {
          // A lost reply: the successor may exist. Its id was chosen before, so look for it.
          if (!await this.deps.host.agent(successor).catch(() => null)) throw new Error(`Paseo didn't create the successor: ${message(error)}`);
        }
      }
      const differences = await this.verify(successor, { record, env, allowed: c.allowed });
      if (differences.length) throw new Error(`The successor (agent ${successor}) doesn't match you, so the role won't move. It stays unused; nothing was archived. ${differences.join(" ")}`);
      await this.deps.store.mutateWorkspace(w.id, x => {
        const h = x.handoff;
        if (!h || h.id !== id || h.state !== "creating" || x.mainAgentId !== caller || (x.mainGeneration ?? 0) !== h.generation) throw new Error("The main agent or the handoff changed while the successor was being made. Nothing moved.");
        Object.assign(h, { state: "verified", updatedAt: this.iso() });
      });
      await this.deps.store.flush();
    } catch (error) {
      await this.stop(w.id, id, message(error));
      throw error;
    }
    return {
      handoffId: id, successorAgentId: successor, state: "verified",
      next: `The successor is ready. The role moves after this turn ends and you stay idle for ${Math.round((this.deps.quietMs ?? HANDOFF_QUIET_MS) / 1000)} seconds. End your turn now: start no job, subagent, schedule, watch or question. If a message reaches you first, or anything is in flight, nothing moves and you can call again. If a turn-end check asks for needs_you, use kind done.`,
    };
  }

  /** Reads the successor back, waiting briefly for Paseo to save its record. */
  private async verify(successor: string, predecessor: Predecessor): Promise<string[]> {
    const until = Date.now() + (this.deps.settleReadMs ?? 5_000);
    for (;;) {
      const agent = await this.deps.host.agent(successor);
      if (agent) {
        const record = await readAgentRecord(this.deps.paseoHome, agent);
        const differences = successorDifferences(predecessor, { record, agent, env: this.env.get(successor) ?? null });
        // The id chosen before the create (Paseo also resolves a prefix or a title), and a root of the same workspace
        // (a parent label is refused with every other label).
        if (agent.id !== successor) differences.push("Paseo answered with another agent than the successor.");
        if (agent.workspaceId !== predecessor.record.workspaceId) differences.push("The successor is in another workspace.");
        if (!differences.length || Date.now() >= until) return differences;
      } else if (Date.now() >= until) return ["Paseo doesn't show the successor."];
      await new Promise(resolve => setTimeout(resolve, 200));
    }
  }

  private describe(c: Checked): Record<string, unknown> {
    const config = c.record!.config!;
    return { workspaceId: c.workspace!.id, mode: config.modeId, model: config.model ?? null, thinking: config.thinkingOptionId ?? null, launchEnvironmentKeys: Object.keys(c.env!).sort() };
  }

  // ---- the checks, on request and again at promotion --------------------------------------------------------------

  /** Everything that must hold, read live. Every source that can't be read is a blocker of its own: nothing is skipped. */
  private async check(caller: string, phase: "request" | "promote", since = 0): Promise<Checked> {
    const out: Checked = { blockers: [], workspace: null, record: null, agent: null, env: this.env.get(caller) ?? null, allowed: [] };
    const refuse = (reason: string) => { out.blockers.push(reason); return out; };
    const { config, problem } = await readHandoffConfig(this.deps.directory);
    if (!config?.enable_main_handoff) return refuse(`Hand off main is off${problem ? ` (${problem})` : ""}. Only the developer can turn it on.`);
    const state = await this.deps.store.snapshot();
    const w = state.workspaces.find(w => w.mainAgentId === caller && w.enable_tracking && !w.archived) ?? null;
    if (!w) return refuse("Only a followed workspace's recorded main agent can hand off.");
    out.workspace = w;
    out.allowed = config.env_keys;
    if (!config.workspaces.includes(w.id)) return refuse("The developer hasn't allowed handoffs in this workspace.");
    if (state.workspaces.some(x => x.batches.some(b => recoveryBatch(b) && b.recipientAgentId === caller))) return refuse("Recovery sessions can't hand off.");
    try {
      const info = await this.deps.host.serverInfo();
      const features = (info?.features ?? {}) as Record<string, unknown>;
      if (!HANDOFF_PASEO_VERSIONS.includes(String(info?.version))) return refuse(`Hand off main was checked on Paseo ${HANDOFF_PASEO_VERSIONS.join(", ")} only; this is ${typeof info?.version === "string" ? info.version : "unknown"}.`);
      const missing = HANDOFF_FEATURES.filter(f => features[f] !== true);
      if (missing.length) return refuse(`This Paseo doesn't offer ${missing.join(", ")}.`);
      const agent = await this.deps.host.agent(caller);
      if (!agent || agent.archivedAt || agent.workspaceId !== w.id) return refuse("Paseo doesn't show you as a live agent of this workspace.");
      out.agent = agent;
      if (isRecovery(agent.labels) || isOverseerAgent(agent.labels) || await this.deps.overseerAgentId() === caller) return refuse("Recovery and Overseer sessions can't hand off.");
      if (agent.labels["paseo.parent-agent-id"]) return refuse("Only a root agent can hand off, not a subagent.");
      out.record = await readAgentRecord(this.deps.paseoHome, agent);
      out.blockers.push(...profileBlockers(out.record, agent, out.env, out.allowed));
      const mode = out.record?.config?.modeId;
      if (!config.profiles.some(p => p === `${agent.provider}:${mode}`)) out.blockers.push("The developer hasn't allowed handoffs for this kind of lead (provider and mode).");
      out.blockers.push(...workspaceBlockers(w, caller));
      out.blockers.push(...await this.inFlight(w, caller, agent, phase, since));
    } catch (error) { return refuse(`Paseo couldn't be asked, so nothing was handed off: ${message(error)}`); }
    out.blockers = [...new Set(out.blockers)];
    return out;
  }

  /** Follow-up's queue entries that involve the workspace or the agent and haven't settled. Synchronous: re-read inside the promoting write. */
  private queued(workspaceId: string, agentId: string): number {
    if (!this.queue) throw new Error("Follow-up's message queue isn't running");
    return this.queue.list().items.filter(i => i.key === workspaceId || i.ref.workspaceId === workspaceId || i.ref.agentId === agentId || i.to === agentId || i.envelope?.to === agentId).length;
  }

  private async inFlight(w: Workspace, caller: string, agent: HandoffAgent, phase: "request" | "promote", since: number): Promise<string[]> {
    const out: string[] = [];
    const source = async (what: string, read: () => Promise<string | null | false>) => {
      try { const reason = await read(); if (reason) out.push(reason); }
      catch (error) { out.push(`Couldn't check ${what}, so nothing was handed off: ${message(error)}.`); }
    };
    await source("Follow-up's message queue", async () => this.queued(w.id, caller) > 0 && "Follow-up messages are still queued or unconfirmed.");
    await source("check watches", async () => await this.deps.facts.watches(caller) > 0 && "You're waiting for PR checks.");
    await source("questions asked of you", async () => await this.deps.facts.asked(caller) > 0 && "A question asked of you has no answer yet.");
    await source("Needs you", async () => { const ask = await this.deps.facts.inboxAsk(caller); return !!ask && `You have an open ask in Needs you: ${ask.slice(0, 80)}`; });
    await source("background jobs", async () => await this.deps.facts.runningJobs(caller) > 0 && "A background job of yours is still running.");
    if (agent.pendingPermissions?.length) out.push("A permission prompt of yours is waiting.");
    if (agent.status === "error") out.push("Your session is in an error state.");
    if (Number(agent.backgroundWork?.count ?? 0) > 0) out.push("Background work of yours is still registered: a shell, monitor, heartbeat or watch.");
    if (phase === "promote" && (running(agent.status) || agent.activeTurn)) out.push("The old lead isn't idle.");
    await source("your subagents", async () => (await this.deps.host.subagents(caller)).some(s => running(s.status)) && "A subagent of yours is still running.");
    await source("child agents", async () => (await this.deps.host.agents()).some(a => a.labels["paseo.parent-agent-id"] === caller && !a.archivedAt && (running(a.status) || Number(a.backgroundWork?.count ?? 0) > 0)) && "An agent you started is still working.");
    await source("finish callbacks", async () => await finishCallbacks(this.deps.paseoHome, caller) > 0 && "A finish callback is still outstanding.");
    await source("pull request watches", async () => await changeRequestWatches(this.deps.paseoHome, caller) > 0 && "A Paseo pull request watch would still message you.");
    await source("heartbeats and schedules", async () => {
      const reply = await this.deps.host.schedules() as { schedules?: unknown; error?: unknown } | null;
      if (!reply || reply.error || !Array.isArray(reply.schedules)) throw new Error("Paseo didn't list its schedules");
      let mine = 0;
      for (const s of reply.schedules as { status?: unknown; target?: { type?: unknown; agentId?: unknown } }[]) {
        const type = s.target?.type;
        if (type !== "agent" && type !== "new-agent") throw new Error("a schedule has a target this version doesn't know");
        if (type === "agent" && s.target!.agentId === caller && s.status !== "completed") mine++;
      }
      return mine > 0 && `${mine} heartbeat${mine === 1 ? "" : "s"} or schedule${mine === 1 ? "" : "s"} still target${mine === 1 ? "s" : ""} you. Delete ${mine === 1 ? "it" : "them"} first.`;
    });
    await source("session timers", async () => {
      const timers = await sessionTimers(this.deps.directory, caller);
      if (!timers) return "Follow-up's Claude hook hasn't reported your session timers yet. It does when a turn ends.";
      if (timers.unknown || timers.count === null) return "Your session timers changed or weren't reported. They are read again when this turn ends.";
      if (timers.count > 0) return "A session timer (CronCreate, ScheduleWakeup or /loop) is still scheduled. Delete it first.";
      // Paseo lists background work only for Claude versions it can follow, so Claude's own count must agree.
      if (timers.background === null) return "Claude didn't report its background work when the last turn ended.";
      if (timers.background > 0) return "Claude still had background work running when the last turn ended.";
      return phase === "promote" && timers.at < since && "Your session timers weren't reported after the turn that asked.";
    });
    await source("the folder's scheduled tasks", async () => await durableTimers(agent.cwd) && "This folder has durable Claude scheduled tasks.");
    await source("Session Guard and compaction", async () => await this.deps.host.paused(caller) && "Session Guard or a compaction holds your session.");
    return out;
  }

  // ---- promotion --------------------------------------------------------------------------------------------------

  private arm(workspaceId: string, handoffId: string, endedAt: number): void {
    if (this.stopped) return;
    this.disarm(handoffId);
    this.waiting.set(handoffId, this.timers.set(() => { this.waiting.delete(handoffId); void this.track(this.promote(workspaceId, handoffId, endedAt)); }, this.deps.quietMs ?? HANDOFF_QUIET_MS));
  }
  private disarm(handoffId: string): void { const handle = this.waiting.get(handoffId); if (handle !== undefined) { this.timers.clear(handle); this.waiting.delete(handoffId); } }

  /** The old lead stayed idle through the quiet window: check everything again, then move the role in one write. */
  private promote(workspaceId: string, handoffId: string, endedAt: number): Promise<void> {
    return this.lane(workspaceId, async () => {
      if (this.stopped) return;
      const h = (await this.deps.store.snapshot()).workspaces.find(w => w.id === workspaceId)?.handoff;
      if (!h || h.id !== handoffId || h.state !== "verified") return;
      try {
        // The Stop hook writes its report as the turn ends, a little before Paseo's turn-end event reaches the worker.
        const c = await this.check(h.from, "promote", Date.parse(h.updatedAt));
        if (c.blockers.length || c.workspace?.id !== workspaceId) throw new Error(c.blockers.join(" ") || "You're no longer this workspace's main agent.");
        if (c.agent!.lastUserMessageAt && Date.parse(c.agent!.lastUserMessageAt) > endedAt) throw new Error("A message reached the old lead after its turn ended.");
        if (!sameValue(h.inputs.envKeys, Object.keys(c.env!).sort()) || h.inputs.modeId !== c.record!.config!.modeId || h.inputs.model !== (c.record!.config?.model ?? null) || h.inputs.thinkingOptionId !== (c.record!.config?.thinkingOptionId ?? null)) throw new Error("The old lead's settings changed since the successor was made.");
        const differences = await this.verify(h.successor, { record: c.record!, env: c.env!, allowed: c.allowed });
        if (differences.length) throw new Error(differences.join(" "));
        const at = this.iso();
        await this.deps.store.mutateWorkspace(workspaceId, w => {
          const x = w.handoff;
          if (this.stopped || !x || x.id !== handoffId || x.state !== "verified") throw new Error("The handoff changed.");
          if (w.mainAgentId !== x.from || (w.mainGeneration ?? 0) !== x.generation) throw new Error("The main agent changed.");
          const blockers = workspaceBlockers(w, x.from);
          if (blockers.length) throw new Error(blockers.join(" "));
          if (this.queued(w.id, x.from)) throw new Error("A Follow-up message was queued.");
          setMainAgent(w, x.successor, "handoff", this.now(), { by: `agent:${x.from}`, reason: x.reason });
          supersede(w, x.from, x.id, at);
          restore(w, x.successor);
          w.completion = null; w.declaration = null;
          Object.assign(x, { state: "promoted", promotedGeneration: w.mainGeneration, updatedAt: at, note: null });
        });
        // The role has moved: a failed write keeps retrying (the store's own), and the briefing is queued either way.
        await this.deps.store.flush().catch(error => console.warn(`[follow-up] after a handoff: ${message(error)}`));
        const now = (await this.deps.store.snapshot()).workspaces.find(w => w.id === workspaceId)!;
        this.held.add(handoffId);
        this.enqueueBriefing(workspaceId, now.handoff!, false);
        await this.queue?.persist();
        await this.deps.promoted?.(workspaceId, h.from, h.successor).catch(error => console.warn(`[follow-up] after a handoff: ${message(error)}`));
      } catch (error) {
        await this.stop(workspaceId, handoffId, message(error));
      }
    });
  }

  private enqueueBriefing(workspaceId: string, h: Handoff, mayHaveLeft: boolean): void {
    if (!this.queue || !h.briefing) return;
    const messageId = stableMessageId(`handoff:${h.id}`);
    this.queue.enqueue({ id: handoffItemId(workspaceId, h.id), kind: "handoff", key: workspaceId, ref: { workspaceId, handoffId: h.id, agentId: h.successor }, messageId, text: handoffMessage(h), priority: "now",
      ...(mayHaveLeft ? { state: "uncertain" as const, envelope: { messageId, to: h.successor, at: h.updatedAt } } : { state: "queued" as const }) });
  }

  /** A handoff that hasn't moved the role stops: the old lead stays main, the successor stays unused and unpicked. */
  private async stop(workspaceId: string, handoffId: string, note: string): Promise<void> {
    this.disarm(handoffId);
    await this.deps.store.mutateWorkspace(workspaceId, w => {
      const h = w.handoff;
      if (h?.id === handoffId && (h.state === "creating" || h.state === "verified")) Object.assign(h, { state: "stopped", note: note.slice(0, 600), updatedAt: this.iso() });
    }).catch(error => console.warn(`[follow-up] couldn't record a stopped handoff: ${message(error)}`));
  }

  // ---- accept, the briefing, rollback -----------------------------------------------------------------------------

  async accept(caller: string): Promise<Record<string, unknown>> {
    const found = (await this.deps.store.snapshot()).workspaces.find(w => w.handoff?.successor === caller);
    if (!found) throw new Error("No handoff names you as its successor.");
    return this.lane(found.id, async () => {
      const done = await this.deps.store.mutateWorkspace(found.id, w => {
        const h = w.handoff;
        if (!h || h.successor !== caller) throw new Error("No handoff names you as its successor.");
        if (h.state === "accepted" && w.mainAgentId === caller && w.mainGeneration === h.promotedGeneration) return { from: h.from, already: true };
        if (h.state !== "promoted") throw new Error(`There's nothing to accept: the handoff is ${h.state.replace("_", " ")}${h.note ? ` (${h.note})` : ""}.`);
        if (w.mainAgentId !== caller || w.mainGeneration !== h.promotedGeneration || !w.enable_tracking || w.archived) throw new Error("The main agent changed since the handoff. Nothing to accept.");
        Object.assign(h, { state: "accepted", briefing: null, updatedAt: this.iso() });
        return { from: h.from, already: false };
      });
      await this.deps.store.flush();
      await this.observe(await this.deps.store.snapshot());
      return { accepted: true, previousMainAgentId: done.from, ...(done.already ? { alreadyAccepted: true } : {}), next: "You are the main agent. Carry on from the briefing; call workspace_status for the workspace's record and sync_workspace before you end your turn." };
    });
  }

  /** The queue's `handoff` channel and the main-role rules for every other send. */
  attach(queue: MessageQueue): void {
    this.queue = queue;
    queue.register("handoff", { resolve: item => this.resolveBriefing(item), project: item => this.projectBriefing(item) });
    queue.guard = this.guard;
  }

  private async resolveBriefing(item: QueueItem): Promise<Resolution> {
    const w = (await this.deps.store.snapshot()).workspaces.find(w => w.id === item.ref.workspaceId);
    const h = w?.handoff;
    if (!w || !h || h.id !== item.ref.handoffId) return { cancel: "The handoff is gone." };
    if (h.state === "accepted") return { settled: "sent" };
    if (h.state !== "promoted" || w.mainAgentId !== h.successor) return { cancel: `The handoff ended${h.note ? `: ${h.note}` : "."}` };
    let agent: HandoffAgent | null;
    try { agent = await this.deps.host.agent(h.successor); }
    catch { return { defer: "Paseo unreachable" }; }
    if (!agent || agent.archivedAt) return { cancel: SUCCESSOR_GONE };
    return { target: { workspaceId: w.id, recipients: [h.successor] } };
  }

  /** A receipt is recorded. Only a successor that can't take messages gives the role back; silence never does. */
  private async projectBriefing(item: QueueItem): Promise<void> {
    const { workspaceId, handoffId } = item.ref;
    if (!workspaceId || !handoffId) return;
    if (item.state === "sent") {
      await this.deps.store.mutateWorkspace(workspaceId, w => { if (w.handoff?.id === handoffId && !w.handoff.deliveredAt) w.handoff.deliveredAt = item.envelope?.at ?? this.iso(); });
    } else if (item.state === "failed" && item.gone || item.state === "cancelled" && item.reason === SUCCESSOR_GONE) await this.rollback(workspaceId, handoffId, item.state === "failed" ? SUCCESSOR_LOST : SUCCESSOR_GONE);
  }

  private async rollback(workspaceId: string, handoffId: string, why: string): Promise<void> {
    const h = (await this.deps.store.snapshot()).workspaces.find(w => w.id === workspaceId)?.handoff;
    if (!h || h.id !== handoffId || h.state !== "promoted") return;
    // Not knowing is not "gone": the handoff stays promoted, and the next start (or a Retry of the briefing) asks again.
    let old: HandoffAgent | null;
    try { old = await this.deps.host.agent(h.from); }
    catch (error) { console.warn(`[follow-up] couldn't give the main role back yet: ${message(error)}`); return; }
    await this.deps.store.mutateWorkspace(workspaceId, w => {
      const x = w.handoff;
      // Anyone else's change since (the developer's, another claim) wins.
      if (!x || x.id !== handoffId || x.state !== "promoted" || w.mainAgentId !== x.successor || w.mainGeneration !== x.promotedGeneration) return;
      // Over: nothing to hold for or give back, so Follow-up's ordinary succession takes it from here.
      if (!old || old.archivedAt || old.workspaceId !== w.id) { Object.assign(x, { state: "ended", briefing: null, note: `${why} The old lead is gone too, so the role stays.`, updatedAt: this.iso() }); return; }
      setMainAgent(w, x.from, "rollback", this.now(), { reason: `The handoff failed: ${why}` });
      restore(w, x.from);
      supersede(w, x.successor, x.id, this.iso());
      Object.assign(x, { state: "rolled_back", briefing: null, note: why, updatedAt: this.iso() });
    });
    await this.deps.store.flush();
    await this.observe(await this.deps.store.snapshot());
  }

  readonly guard: QueueGuard = {
    // Only a workspace that has handed off (or is about to) fences its sends; everywhere else nothing changes.
    token: async key => { const w = (await this.deps.store.snapshot()).workspaces.find(w => w.id === key); return w?.handoff ? String(w.mainGeneration ?? 0) : ""; },
    route: async (item: QueueItem, target: Target) => {
      if (item.kind === "handoff") return { target };
      const workspaces = (await this.deps.store.snapshot()).workspaces;
      const home = (w: Workspace) => w.id === (target.workspaceId ?? item.key);
      let recipients = target.recipients;
      let redirected = false;
      // An answer to a lead that handed its role on (even generations ago) reaches whoever leads now.
      if (FOLLOWS_ROLE.has(item.kind)) recipients = [...new Set(recipients.map(r => {
        const lead = workspaces.find(w => home(w) && isSuperseded(w, r))?.mainAgentId;
        redirected ||= !!lead;
        return lead ?? r;
      }))];
      const waits = (r: string) => workspaces.some(w => w.handoff?.state === "promoted" && w.handoff.successor === r && w.mainAgentId === r);
      if (recipients[0] && waits(recipients[0])) return { hold: HANDOFF_HOLD };
      recipients = recipients.filter(r => !waits(r));
      const same = recipients.length === target.recipients.length && recipients.every((r, i) => r === target.recipients[i]);
      return { target: same ? target : { ...target, recipients }, ...(redirected ? { behindTurn: true } : {}) };
    },
  };

  // ---- plumbing ---------------------------------------------------------------------------------------------------

  /** One handoff operation per workspace at a time: two calls make one successor. */
  private lane<T>(workspaceId: string, work: () => Promise<T>): Promise<T> {
    const run = (this.lanes.get(workspaceId) ?? Promise.resolve()).then(work, work);
    const settled = run.then(() => undefined, () => undefined);
    this.lanes.set(workspaceId, settled);
    void settled.then(() => { if (this.lanes.get(workspaceId) === settled) this.lanes.delete(workspaceId); });
    return run;
  }
  private track(work: Promise<void>): Promise<void> {
    const run = work.catch(error => console.warn(`[follow-up] hand off main: ${message(error)}`));
    this.running.add(run);
    void run.finally(() => this.running.delete(run));
    return run;
  }
}
