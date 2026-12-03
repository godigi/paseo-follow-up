import { randomUUID, createHash } from "node:crypto";
import type { Workspace, State } from "../shared/model";
import {
  HANDOFF_FEATURES, HANDOFF_HELD_BLOCKER, HANDOFF_HOLD, HANDOFF_PASEO_VERSIONS, HANDOFF_PREFIX, HANDOFF_QUIET_MS, handoffMessage, isSuperseded,
  pendingCandidate, profileBlockers, restore, sameValue, successorDifferences, supersede, workspaceBlockers, type AgentRecord, type Handoff,
  type HandoffAgent, type HandoffConfig,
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
import { Refusal, changeRequestWatches, durableTimers, finishCallbacks, handoffAllowedNow, readAgentRecord, readHandoffConfig, sessionTimers } from "./handoff-files";
export { Refusal };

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
  /** Whether the message is in the agent's own chat since `since` (`marker`: its first line). Null: unknown. */
  arrived(agentId: string, messageId: string, since: string, marker: string): Promise<boolean | null>;
}
export type SuccessorOptions = { agentId: string; idempotencyKey: string; workspaceId: string; cwd: string; provider: "claude"; modeId: string; model?: string; thinkingOptionId?: string; title?: string; env: Record<string, string> };

/** Read again as often as wanted, with no await. Throws when it can't be known. */
export type Now<T> = () => T;
/** What Follow-up itself holds for one agent. Each loads what it reads, and throws when that can't be read. */
export interface HandoffFacts {
  watches(agentId: string): Promise<Now<number>>;
  asked(agentId: string): Promise<Now<number>>;
  /** The agent's open ask or permission prompt in Needs you, or null. */
  inboxAsk(agentId: string): Promise<Now<string | null>>;
  runningJobs(agentId: string): Promise<Now<number>>;
  /** Another plugin's asks of the workspace's run, read fresh. */
  outsideAsks(workspace: Workspace, cwd: string): Promise<Now<number>>;
}

export type HandoffDeps = {
  directory: string;
  paseoHome: string;
  store: Pick<Store, "snapshot" | "mutate" | "mutateWorkspace" | "flush" | "peek" | "commitNow" | "idle">;
  host: HandoffHost;
  facts: HandoffFacts;
  overseerAgentId(): Promise<string | null>;
  /** After the role moved and that is saved: Follow-up's own follow-ups (the old lead's finish flag, a workspace read). */
  promoted?(workspaceId: string, from: string, successor: string): Promise<void>;
  now?: () => number;
  timers?: Timers;
  quietMs?: number;
  /** How long a just-created successor's saved record and snapshot are waited for. */
  settleReadMs?: number;
};

/** A session Paseo is opening, as the session_open hook got it. */
export type SessionOpening = { agentId: string; provider: string; workspaceId?: string | null; reason?: string; env?: Record<string, string>; background?: boolean };

const PLAN_MS = 2 * 60_000;
/** Waits between tries of a save or a rollback that couldn't finish: the last one repeats. */
export const HANDOFF_RETRY_MS = [5_000, 15_000, 60_000, 300_000] as const;
/** How often the checks are run again when Follow-up's own state was being written at the moment of the role change. */
const COMMIT_TRIES = 5;
const SUCCESSOR_GONE = "The successor is gone, so it never got the briefing.";
const SUCCESSOR_LOST = "The successor's conversation is gone.";
export const handoffItemId = (workspaceId: string, handoffId: string) => `handoff:${workspaceId}:${handoffId}`;
const running = (status: string) => status === "running" || status === "initializing";
/** Provider subagents Paseo reports as over; any other status, a new one included, still counts. */
const SETTLED_SUBAGENT = new Set(["completed", "failed", "canceled"]);
/** Queue kinds whose recipient is "whoever leads": a lead that handed the role on is redirected to the current main. */
const FOLLOWS_ROLE = new Set(["answer", "brief", "repair", "recovery", "scheduled"]);
const why = (error: unknown, otherwise: string) => error instanceof Refusal ? error.message : otherwise;
/** A log line of our own words: an error's text can quote what a host was given, so it is never repeated. */
const warn = (line: string, error?: unknown) => console.warn(`[follow-up] hand off main: ${line}${error instanceof Refusal ? ` (${error.message})` : ""}`);

/**
 * That Paseo can't be holding a stopped turn's messages for an agent. `ok` false: not yet shown. `since`: when what
 * shows it happened; `started` and `turn`: the newest turn seen; `checking`: the last turn's end being read.
 */
type Proof = { ok: boolean; since: number; started?: number; turn?: string; ended?: string; checking?: Promise<void> };
type Input = { briefing: string; reason: string; confirm?: boolean; planId?: string };
type Predecessor = Parameters<typeof successorDifferences>[0];
type Checked = {
  blockers: string[]; workspace: Workspace | null; record: AgentRecord | null; agent: HandoffAgent | null; env: Record<string, string> | null; allowed: string[];
  /** What Follow-up itself holds, read again with no await. */
  again: () => string[];
};
/** At promotion: the successor to compare, when the asking turn was reported (`since`) and when it ended. */
type Promotion = { successor: string; since: number; endedAt: number };
type Plan = { caller: string; workspaceId: string; operation: "hand_off_main"; generation: number; digest: string; expires: number };

/**
 * Hand off main (docs/hand-off-main.md). The caller's id is always the daemon's (a native tool's context), never an
 * argument. The first version moves nothing that is in flight: it refuses instead. In order:
 *
 * 1. `hand_off_main` (dry run, then confirm) re-reads the caller, writes one intent to disk (successor id, creation key,
 *    inputs without environment values), creates the successor with no prompt, and reads it back.
 * 2. The role moves only after that turn ends and the old lead stays idle for HANDOFF_QUIET_MS, with every check run
 *    again: only then can a message Paseo held behind the turn, or a session timer, be ruled out. Paseo and the files
 *    are read last, and the role moves with no await after them.
 * 3. Once that is saved, the briefing is queued as its own envelope; other Follow-up messages to the successor wait for
 *    `accept_handoff`, which takes only a briefing Follow-up can see in the successor's chat.
 *
 * Nothing is ever archived, cancelled or interrupted.
 */
export class MainHandoff {
  /**
   * Launch environment per agent, as this worker's session_open hook saw it, only while hand off main is on for the
   * agent's workspace. Follow-up keeps it in memory and writes, logs and returns no value of it (Paseo itself saves the
   * successor's, like any agent's, in its agent record).
   */
  private env = new Map<string, { workspaceId: string; env: Record<string, string> }>();
  private opens = new Map<string, object>();
  /** Agents Paseo can't be holding a stopped turn's messages for (HANDOFF_HELD_BLOCKER). */
  private proofs = new Map<string, Proof>();
  /** Agents of a promotion being checked, and whether a turn of theirs started since. */
  private stirring = new Map<string, boolean>();
  /** Handoffs whose last change of role isn't saved yet: nothing that follows from it happens. */
  private unsettled = new Set<string>();
  private told = new Set<string>();
  private plans = new Map<string, Plan>();
  private lanes = new Map<string, Promise<unknown>>();
  private waiting = new Map<string, unknown>();
  private retries = new Map<string, unknown>();
  private held = new Set<string>();
  private queue: MessageQueue | null = null;
  private running = new Set<Promise<unknown>>();
  private stopped = false;
  constructor(private deps: HandoffDeps) {}
  private now(): number { return (this.deps.now ?? Date.now)(); }
  private get timers(): Timers { return this.deps.timers ?? realTimers; }
  private iso(): string { return new Date(this.now()).toISOString(); }

  // ---- what the worker tells it -----------------------------------------------------------------------------------

  /** The developer's settings while hand off main is on. Off or unreadable: everything noted about agents is dropped. */
  private async config(): Promise<{ config: HandoffConfig | null; problem: string | null }> {
    const read = await readHandoffConfig(this.deps.directory);
    if (!read.config?.enable_main_handoff) {
      this.env.clear(); this.proofs.clear();
      return { config: null, problem: read.problem };
    }
    for (const [id, noted] of this.env) if (!read.config.workspaces.includes(noted.workspaceId)) { this.env.delete(id); this.proofs.delete(id); }
    return read;
  }
  private envOf(agentId: string): Record<string, string> | null { return this.env.get(agentId)?.env ?? null; }
  /** The agents whose launch environment is held (tests: nothing is while the feature is off). */
  noted(): string[] { return [...this.env.keys()]; }

  /**
   * session_open, before anything else touches the request: the environment Paseo launches this session with, kept only
   * for a visible Claude session of an allowed workspace while hand off main is on. A session being created has nothing
   * held.
   */
  async attest(o: SessionOpening): Promise<void> {
    const env = { ...o.env };
    const open = {};
    this.opens.set(o.agentId, open);
    // What an earlier session of this agent started with never stands in for this one.
    this.env.delete(o.agentId);
    const born: Proof | null = o.reason === "create" ? { ok: false, since: this.now() } : null;
    if (born) this.proofs.set(o.agentId, born);
    try {
      if (o.provider !== "claude" || !o.workspaceId || o.background) return;
      const { config } = await this.config();
      if (this.opens.get(o.agentId) !== open || !config?.workspaces.includes(o.workspaceId)) return;
      this.env.set(o.agentId, { workspaceId: o.workspaceId, env });
      if (born && this.proofs.get(o.agentId) === born) born.ok = true;
    } finally {
      if (born && !born.ok && this.proofs.get(o.agentId) === born) this.proofs.delete(o.agentId);
      if (this.opens.get(o.agentId) === open) this.opens.delete(o.agentId);
    }
  }
  /** The agent's session closed: its next one is seen again when it opens. */
  closed(agentId: string): void { this.env.delete(agentId); this.opens.delete(agentId); }
  archived(agentId: string): void { this.closed(agentId); this.proofs.delete(agentId); }
  workspaceArchived(workspaceId: string): void { for (const [id, noted] of this.env) if (noted.workspaceId === workspaceId) this.archived(id); }

  /** A turn started. Synchronous, and called before anything is awaited, so a promotion being checked sees it. */
  noteTurnStart(agentId: string, turnId: string | null = null): void {
    if (this.stirring.has(agentId)) this.stirring.set(agentId, true);
    const proof = this.proofs.get(agentId);
    if (proof && !(turnId && proof.turn === turnId)) { proof.turn = turnId ?? undefined; proof.started = this.now(); }
  }
  /**
   * A turn ended. Anything but completed may have been a Stop: what Paseo holds for the agent is unknown again. So may a
   * completed one: Paseo 0.18.2 ends a stopped turn Claude started by itself (background work or a timer woke it) as
   * completed. Claude runs no Stop hook for a turn that was stopped, so without Follow-up's Stop report from this turn
   * the proof is dropped. Noted before anything is awaited; settles once the report has been read.
   */
  noteTurnEnd(agentId: string, outcome: string, turnId: string | null = null): Promise<void> {
    if (outcome !== "completed") { this.proofs.delete(agentId); return Promise.resolve(); }
    const proof = this.proofs.get(agentId);
    if (!proof) return Promise.resolve();
    if (turnId && proof.ended === turnId) return proof.checking ?? Promise.resolve();
    proof.ended = turnId ?? undefined;
    const from = Math.max(proof.since, proof.started ?? 0);
    const stood = proof.ok;
    proof.ok = false;
    proof.checking = this.track((async () => {
      const report = await sessionTimers(this.deps.directory, agentId).catch(() => null);
      if (this.proofs.get(agentId) !== proof) return;
      // A timer tool's record (unknown) isn't the Stop hook's.
      if (report && !report.unknown && report.at >= from) proof.ok ||= stood;
      else this.proofs.delete(agentId);
    })());
    return proof.checking;
  }

  /**
   * A message of Follow-up's own is about to go straight to the agent (never queued behind a turn). Paseo sends whatever
   * it held along with it, so a confirmed one rules held messages out, unless a turn was stopped since this call.
   */
  sending(agentId: string): (reached: boolean) => void {
    let entry = this.proofs.get(agentId);
    if (!entry) { entry = { ok: false, since: this.now() }; this.proofs.set(agentId, entry); }
    const proof = entry;
    const drop = () => { if (this.proofs.get(agentId) === proof && !proof.ok) this.proofs.delete(agentId); };
    return reached => {
      if (!reached) { drop(); return; }
      void this.track((async () => {
        const { config } = await this.config();
        const allowed = !!config && (await this.deps.store.snapshot()).workspaces.some(w => config.workspaces.includes(w.id) && (w.mainAgentId === agentId || w.contributorAgentIds?.includes(agentId)));
        if (!allowed) drop();
        else if (this.proofs.get(agentId) === proof) proof.ok = true;
      })());
    };
  }

  /**
   * Whether this Claude session gets the two tools. Off unless the developer's file names its workspace; a successor
   * that still owes its accept keeps them even if handoffs were turned off since, or it could never take its messages.
   */
  async offered(provider: string, workspaceId: string | null, agentId: string): Promise<boolean> {
    if (provider !== "claude" || !workspaceId) return false;
    const h = (await this.deps.store.snapshot()).workspaces.find(w => w.id === workspaceId)?.handoff;
    if (h?.state === "promoted" && h.successor === agentId) return true;
    const { config, problem } = await this.config();
    if (problem) console.warn(`[follow-up] hand off main is off: ${problem}`);
    return !!config?.workspaces.includes(workspaceId);
  }

  turnStarted(agentId: string, turnId: string | null): Promise<void> {
    this.noteTurnStart(agentId, turnId);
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
    const noted = this.noteTurnEnd(agentId, outcome, turnId);
    const endedAt = this.now();
    return this.track((async () => {
      await noted;
      for (const w of (await this.deps.store.snapshot()).workspaces) {
        const h = w.handoff;
        if (!h || h.from !== agentId) continue;
        // The call that makes the successor is part of the turn, so a turn that ends first was cut short.
        if (h.state === "creating") await this.stop(w.id, h.id, "The turn that asked ended before the successor was ready.");
        if (h.state !== "verified") continue;
        if (outcome !== "completed") await this.stop(w.id, h.id, "The turn that asked didn't complete.");
        else if (!h.turnId || turnId !== h.turnId) await this.stop(w.id, h.id, "A different turn ended than the one that asked.");
        else this.arm(w.id, h.id, endedAt);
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
    // Turned off by hand: what was noted goes with the next write, not only with the next session.
    if (this.env.size || this.proofs.size) void this.track(this.config().then(() => undefined));
  }

  async idle(): Promise<void> { while (this.running.size || this.lanes.size) await Promise.allSettled([...this.running, ...this.lanes.values()]); }
  close(): void { this.stopped = true; for (const handle of [...this.waiting.values(), ...this.retries.values()]) this.timers.clear(handle); this.waiting.clear(); this.retries.clear(); }

  // ---- hand_off_main ----------------------------------------------------------------------------------------------

  handOff(caller: string, input: Input): Promise<Record<string, unknown>> { return this.answered(() => this.request(caller, input)); }

  /** Only Follow-up's own words leave a tool call: anything else becomes one line that repeats nothing. */
  private async answered<T>(work: () => Promise<T>): Promise<T> {
    try { return await work(); }
    catch (error) {
      if (error instanceof Refusal) throw error;
      warn("a call failed");
      throw new Refusal("Follow-up hit an error it can't repeat safely. Check workspace_status for what happened before trying again.");
    }
  }

  private async request(caller: string, input: Input): Promise<Record<string, unknown>> {
    const digest = createHash("sha256").update(JSON.stringify([input.briefing, input.reason])).digest("hex");
    const checked = await this.check(caller, null);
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
    if (!plan || plan.caller !== caller || plan.operation !== "hand_off_main" || plan.digest !== digest || plan.expires < this.now()) throw new Refusal("That plan isn't yours, has expired, or the briefing or reason changed. Run the dry run again.");
    this.plans.delete(input.planId!);
    return this.lane(plan.workspaceId, async () => {
      const now = await this.check(caller, null);
      if (now.blockers.length || !now.workspace) throw new Refusal(`Nothing was changed: ${now.blockers.join(" ")}`);
      if (now.workspace.id !== plan.workspaceId || (now.workspace.mainGeneration ?? 0) !== plan.generation) throw new Refusal("The main agent changed since the dry run. Run it again.");
      return this.prepare(caller, input, now);
    });
  }

  /** Flushes the intent, makes (or finds) its one successor, reads it back, and leaves the role where it is. */
  private async prepare(caller: string, input: Input, c: Checked): Promise<Record<string, unknown>> {
    const w = c.workspace!, record = c.record!, env = c.env!;
    const turnId = turnIdOf(c.agent!.activeTurn);
    if (!turnId) throw new Refusal("Nothing was changed: Paseo didn't name your running turn.");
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
      else if (!gone && existing) throw new Refusal(`Nothing was changed: an earlier handoff left a successor (agent ${earlier.successor}) made with other settings. The developer can archive it; Follow-up never does.`);
    }
    const id = intent?.id ?? randomUUID();
    const successor = intent?.successor ?? randomUUID();
    const creationKey = intent?.creationKey ?? `follow-up-handoff:${id}`;
    const at = this.iso();
    await this.deps.store.mutateWorkspace(w.id, x => {
      const blockers = workspaceBlockers(x, caller);
      if (blockers.length || (x.mainGeneration ?? 0) !== (w.mainGeneration ?? 0)) throw new Refusal(`Nothing was changed: ${blockers.join(" ") || "the main agent changed."}`);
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
        } catch {
          // A lost reply: the successor may exist. Its id was chosen before, so look for it. Paseo's error is not
          // repeated: it can quote the launch environment it was given.
          if (!await this.deps.host.agent(successor).catch(() => null)) throw new Refusal("Paseo didn't create the successor, or couldn't confirm that it did. Nothing moved.");
        }
      }
      const { differences } = await this.verify(successor, { record, agent: c.agent!, env, allowed: c.allowed });
      if (differences.length) throw new Refusal(`The successor (agent ${successor}) doesn't match you, so the role won't move. It stays unused; nothing was archived. ${differences.join(" ")}`);
      await this.deps.store.mutateWorkspace(w.id, x => {
        const h = x.handoff;
        if (!h || h.id !== id || h.state !== "creating" || x.mainAgentId !== caller || (x.mainGeneration ?? 0) !== h.generation) throw new Refusal("The main agent or the handoff changed while the successor was being made. Nothing moved.");
        Object.assign(h, { state: "verified", updatedAt: this.iso() });
      });
      await this.deps.store.flush();
    } catch (error) {
      const reason = why(error, "Follow-up hit an error while making the successor. Nothing moved.");
      await this.stop(w.id, id, reason);
      throw new Refusal(reason);
    }
    return {
      handoffId: id, successorAgentId: successor, state: "verified",
      next: `The successor is ready. The role moves after this turn ends and you stay idle for ${Math.round((this.deps.quietMs ?? HANDOFF_QUIET_MS) / 1000)} seconds. End your turn now: start no job, subagent, schedule, watch or question. If a message reaches you first, or anything is in flight, nothing moves and you can call again. If a turn-end check asks for needs_you, use kind done.`,
    };
  }

  /** Reads the successor back, waiting briefly for Paseo to save its record. */
  private async verify(successor: string, predecessor: Predecessor): Promise<{ differences: string[]; record: AgentRecord | null }> {
    const until = Date.now() + (this.deps.settleReadMs ?? 5_000);
    for (;;) {
      const agent = await this.deps.host.agent(successor);
      if (agent) {
        const record = await readAgentRecord(this.deps.paseoHome, agent);
        const differences = this.compare(successor, predecessor, record, agent);
        if (!differences.length || Date.now() >= until) return { differences, record };
      } else if (Date.now() >= until) return { differences: ["Paseo doesn't show the successor."], record: null };
      await new Promise(resolve => setTimeout(resolve, 200));
    }
  }
  private compare(successor: string, predecessor: Predecessor, record: AgentRecord | null, agent: HandoffAgent): string[] {
    const differences = successorDifferences(predecessor, { record, agent, env: this.envOf(successor) });
    // The id chosen before the create (Paseo also resolves a prefix or a title), and a root of the same workspace
    // (a parent label is refused with every other label).
    if (agent.id !== successor) differences.push("Paseo answered with another agent than the successor.");
    if (agent.workspaceId !== predecessor.record.workspaceId) differences.push("The successor is in another workspace.");
    return differences;
  }

  private describe(c: Checked): Record<string, unknown> {
    const config = c.record!.config!;
    return { workspaceId: c.workspace!.id, mode: config.modeId, model: config.model ?? null, thinking: config.thinkingOptionId ?? null, launchEnvironmentKeys: Object.keys(c.env!).sort() };
  }

  // ---- the checks, on request and again at promotion --------------------------------------------------------------

  /**
   * Everything that must hold, read live. Every source that can't be read is a blocker of its own: nothing is skipped.
   * What is in flight is read last, after the successor at a promotion, so nothing is awaited between that read and the
   * role moving.
   */
  private async check(caller: string, promotion: Promotion | null): Promise<Checked> {
    const out: Checked = { blockers: [], workspace: null, record: null, agent: null, env: null, allowed: [], again: () => [] };
    const refuse = (reason: string) => { out.blockers.push(reason); return out; };
    const { config, problem } = await this.config();
    if (!config) return refuse(`Hand off main is off${problem ? ` (${problem})` : ""}. Only the developer can turn it on.`);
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
      if (!HANDOFF_PASEO_VERSIONS.includes(String(info?.version))) return refuse(`Hand off main was checked on Paseo ${HANDOFF_PASEO_VERSIONS.join(", ")} only; this is ${/^[\w.-]{1,40}$/.test(String(info?.version)) ? String(info!.version) : "unknown"}.`);
      const missing = HANDOFF_FEATURES.filter(f => features[f] !== true);
      if (missing.length) return refuse(`This Paseo doesn't offer ${missing.join(", ")}.`);
      const agent = await this.deps.host.agent(caller);
      if (!agent || agent.archivedAt || agent.workspaceId !== w.id) return refuse("Paseo doesn't show you as a live agent of this workspace.");
      out.agent = agent;
      let overseer: string | null;
      try { overseer = await this.deps.overseerAgentId(); }
      catch (error) { return refuse(`Couldn't check the Overseer's record, so nothing was handed off${error instanceof Refusal ? `: ${error.message}` : ""}.`); }
      if (isRecovery(agent.labels) || isOverseerAgent(agent.labels) || overseer === caller) return refuse("Recovery and Overseer sessions can't hand off.");
      if (agent.labels["paseo.parent-agent-id"]) return refuse("Only a root agent can hand off, not a subagent.");
      out.record = await readAgentRecord(this.deps.paseoHome, agent);
      out.env = this.envOf(caller);
      out.blockers.push(...profileBlockers(out.record, agent, out.env, out.allowed));
      const mode = out.record?.config?.modeId;
      if (!config.profiles.some(p => p === `${agent.provider}:${mode}`)) out.blockers.push("The developer hasn't allowed handoffs for this kind of lead (provider and mode).");
      out.blockers.push(...workspaceBlockers(w, caller));
      if (promotion && out.record && out.env) out.blockers.push(...(await this.verify(promotion.successor, { record: out.record, agent, env: out.env, allowed: out.allowed })).differences);
      const flight = await this.inFlight(w, caller, out, promotion);
      out.blockers.push(...flight.blockers);
      out.again = flight.again;
    } catch (error) { return refuse(`Paseo couldn't be asked, so nothing was handed off${error instanceof Refusal ? `: ${error.message}` : ""}.`); }
    out.blockers = [...new Set(out.blockers)];
    return out;
  }

  /** Follow-up's queue entries that involve the workspace or the agent and haven't settled. */
  private queued(workspaceId: string, agentId: string): number {
    if (!this.queue) throw new Refusal("Follow-up's message queue isn't running");
    if (this.queue.unreadable) throw new Refusal("queue.json couldn't be read when Follow-up started");
    return this.queue.list().items.filter(i => i.key === workspaceId || i.ref.workspaceId === workspaceId || i.ref.agentId === agentId || i.to === agentId || i.envelope?.to === agentId).length;
  }

  /** Everything that reads Paseo or a file for what is in flight, all at once and last. */
  private async inFlight(w: Workspace, caller: string, c: Checked, promotion: Promotion | null): Promise<{ blockers: string[]; again: () => string[] }> {
    type Found = string | string[] | null | false;
    const agent = c.agent!;
    const own: (() => string[])[] = [];
    const unreadable = (what: string, error: unknown) => `Couldn't check ${what}, so nothing was handed off${error instanceof Refusal ? `: ${error.message}` : ""}.`;
    const source = async (what: string, read: () => Promise<Found>): Promise<string[]> => {
      try { return [await read()].flat().filter((r): r is string => !!r); }
      catch (error) { return [unreadable(what, error)]; }
    };
    /** Follow-up's own: loaded here, and read again with no await right before the role moves. */
    const mine = (what: string, load: () => Promise<Now<string | null | false>>) => source(what, async () => {
      const now = await load();
      const again = () => { try { const reason = now(); return reason ? [reason] : []; } catch (error) { return [unreadable(what, error)]; } };
      own.push(again);
      return again();
    });
    const counted = (n: Promise<Now<number>>, reason: string) => n.then(now => () => now() > 0 && reason);
    const blockers = await Promise.all([
      mine("Follow-up's message queue", async () => () => this.queued(w.id, caller) > 0 && "Follow-up messages are still queued or unconfirmed."),
      mine("check watches", () => counted(this.deps.facts.watches(caller), "You're waiting for PR checks.")),
      mine("questions asked of you", () => counted(this.deps.facts.asked(caller), "A question asked of you has no answer yet.")),
      mine("Needs you", async () => { const now = await this.deps.facts.inboxAsk(caller); return () => { const ask = now(); return !!ask && `You have an open ask in Needs you: ${ask.slice(0, 80)}`; }; }),
      mine("background jobs", () => counted(this.deps.facts.runningJobs(caller), "A background job of yours has no exit receipt, so it may still be running.")),
      mine("outside runs", () => counted(this.deps.facts.outsideAsks(w, agent.cwd), "An outside run still has an ask open, or an answer on its way.")),
      source("your session", async () => {
        const now = await this.deps.host.agent(caller);
        if (!now || now.archivedAt || now.workspaceId !== w.id) return "Paseo doesn't show you as a live agent of this workspace.";
        const saved = await readAgentRecord(this.deps.paseoHome, now);
        const out = profileBlockers(saved, now, c.env, c.allowed);
        const settings = (r: AgentRecord | null) => [r?.cwd, r?.title ?? null, r?.config ?? null, r?.launchEnv ?? null, r?.controls ?? null, r?.features ?? null];
        if (!sameValue(settings(saved), settings(c.record))) out.push("Your saved settings changed during the check.");
        if (!Array.isArray(now.pendingPermissions)) out.push("Paseo didn't report your permission prompts.");
        else if (now.pendingPermissions.length) out.push("A permission prompt of yours is waiting.");
        if (now.status === "error") out.push("Your session is in an error state.");
        if (Number(now.backgroundWork?.count ?? 0) > 0) out.push("Background work of yours is still registered: a shell, monitor, heartbeat or watch.");
        if (promotion && (running(now.status) || now.activeTurn)) out.push("The old lead isn't idle.");
        if (promotion && now.lastUserMessageAt && !(Date.parse(now.lastUserMessageAt) <= promotion.endedAt)) out.push("A message reached the old lead after its turn ended.");
        if ((now.title ?? null) !== (agent.title ?? null)) out.push("Your title changed during the check.");
        return out;
      }),
      source("the successor", async () => {
        if (!promotion || !c.record || !c.env) return null;
        const now = await this.deps.host.agent(promotion.successor);
        return now ? this.compare(promotion.successor, { record: c.record, agent, env: c.env, allowed: c.allowed }, await readAgentRecord(this.deps.paseoHome, now), now) : "Paseo doesn't show the successor.";
      }),
      source("your subagents", async () => (await this.deps.host.subagents(caller)).some(s => !SETTLED_SUBAGENT.has(s.status)) && "A subagent of yours is still running."),
      source("child agents", async () => (await this.deps.host.agents()).some(a => a.labels["paseo.parent-agent-id"] === caller && !a.archivedAt && (running(a.status) || Number(a.backgroundWork?.count ?? 0) > 0)) && "An agent you started is still working."),
      source("finish callbacks", async () => await finishCallbacks(this.deps.paseoHome, caller) > 0 && "A finish callback is still outstanding."),
      source("pull request watches", async () => await changeRequestWatches(this.deps.paseoHome, caller) > 0 && "A Paseo pull request watch would still message you."),
      source("heartbeats and schedules", async () => {
        const reply = await this.deps.host.schedules() as { schedules?: unknown; error?: unknown } | null;
        if (!reply || reply.error || !Array.isArray(reply.schedules)) throw new Refusal("Paseo didn't list its schedules");
        let count = 0;
        for (const s of reply.schedules as { status?: unknown; target?: { type?: unknown; agentId?: unknown } }[]) {
          const type = s.target?.type;
          if (type !== "agent" && type !== "new-agent") throw new Refusal("a schedule has a target this version doesn't know");
          if (type === "agent" && s.target!.agentId === caller && s.status !== "completed") count++;
        }
        return count > 0 && `${count} heartbeat${count === 1 ? "" : "s"} or schedule${count === 1 ? "" : "s"} still target${count === 1 ? "s" : ""} you. Delete ${count === 1 ? "it" : "them"} first.`;
      }),
      source("session timers", async () => {
        const timers = await sessionTimers(this.deps.directory, caller);
        if (!timers) return "Follow-up's Claude hook hasn't reported your session timers yet. It does when a turn ends.";
        if (timers.unknown || timers.count === null) return "Your session timers changed or weren't reported. They are read again when this turn ends.";
        if (timers.count > 0) return "A session timer (CronCreate, ScheduleWakeup or /loop) is still scheduled. Delete it first.";
        // Paseo lists background work only for Claude versions it can follow, so Claude's own count must agree.
        if (timers.background === null) return "Claude didn't report its background work when the last turn ended.";
        if (timers.background > 0) return "Claude still had background work running when the last turn ended.";
        // The Stop hook writes its report as the turn ends, a little before Paseo's turn-end event reaches the worker.
        return !!promotion && timers.at < promotion.since && "Your session timers weren't reported after the turn that asked.";
      }),
      source("the folder's scheduled tasks", async () => await durableTimers(agent.cwd) && "This folder has durable Claude scheduled tasks."),
      source("Session Guard and compaction", async () => await this.deps.host.paused(caller) && "Session Guard or a compaction holds your session, or a compaction's continuation never arrived."),
      mine("messages Paseo holds", async () => { await this.proofs.get(caller)?.checking; return () => !this.proofs.get(caller)?.ok && HANDOFF_HELD_BLOCKER; }),
    ]);
    return { blockers: blockers.flat(), again: () => own.flatMap(read => read()) };
  }

  // ---- promotion --------------------------------------------------------------------------------------------------

  private arm(workspaceId: string, handoffId: string, endedAt: number): void {
    if (this.stopped) return;
    this.disarm(handoffId);
    this.waiting.set(handoffId, this.timers.set(() => { this.waiting.delete(handoffId); void this.track(this.promote(workspaceId, handoffId, endedAt)); }, this.deps.quietMs ?? HANDOFF_QUIET_MS));
  }
  private disarm(handoffId: string): void { const handle = this.waiting.get(handoffId); if (handle !== undefined) { this.timers.clear(handle); this.waiting.delete(handoffId); } }

  /**
   * The old lead stayed idle through the quiet window: check everything again, then move the role. The checks end with
   * what Paseo and the files say; from the last of those reads to the write nothing is awaited. A write of Follow-up's
   * own in progress at that moment means checking again.
   */
  private promote(workspaceId: string, handoffId: string, endedAt: number): Promise<void> {
    return this.lane(workspaceId, async () => {
      for (let attempt = 1; ; attempt++) {
        if (this.stopped) return;
        const h = (await this.deps.store.snapshot()).workspaces.find(w => w.id === workspaceId)?.handoff;
        if (!h || h.id !== handoffId || h.state !== "verified") return;
        const agents = [h.from, h.successor];
        for (const id of agents) this.stirring.set(id, false);
        try {
          const c = await this.check(h.from, { successor: h.successor, since: Date.parse(h.updatedAt), endedAt });
          if (c.blockers.length || c.workspace?.id !== workspaceId) throw new Refusal(c.blockers.join(" ") || "You're no longer this workspace's main agent.");
          const config = c.record!.config!;
          const settings: Handoff["inputs"] = { provider: "claude", cwd: c.record!.cwd, title: c.record!.title ?? null, modeId: config.modeId!, model: config.model ?? null, thinkingOptionId: config.thinkingOptionId ?? null, envKeys: Object.keys(c.env!).sort() };
          if (!sameValue(h.inputs, settings)) throw new Refusal("The old lead's settings changed since the successor was made.");
          // Nothing is awaited from here until the role has moved.
          const own = c.again();
          if (own.length) throw new Refusal(own.join(" "));
          if (agents.some(id => this.stirring.get(id))) throw new Refusal("A turn started while the last checks ran.");
          if (!handoffAllowedNow(this.deps.directory, workspaceId)) throw new Refusal("Hand off main is off.");
          const at = this.iso();
          const moved = this.deps.store.commitNow(workspaceId, w => {
            const x = w.handoff;
            if (this.stopped || !x || x.id !== handoffId || x.state !== "verified") throw new Refusal("The handoff changed.");
            if (w.mainAgentId !== x.from || (w.mainGeneration ?? 0) !== x.generation) throw new Refusal("The main agent changed.");
            const blockers = workspaceBlockers(w, x.from);
            if (blockers.length) throw new Refusal(blockers.join(" "));
            setMainAgent(w, x.successor, "handoff", this.now(), { by: `agent:${x.from}`, reason: x.reason });
            supersede(w, x.from, x.id, at);
            restore(w, x.successor);
            w.completion = null; w.declaration = null;
            Object.assign(x, { state: "promoted", promotedGeneration: w.mainGeneration, updatedAt: at, note: null });
          });
          if (moved) { this.unsettled.add(handoffId); await this.settle(workspaceId, handoffId); return; }
          if (attempt >= COMMIT_TRIES) throw new Refusal("Follow-up's own state kept changing. Call hand_off_main again.");
        } catch (error) {
          await this.stop(workspaceId, handoffId, why(error, "Follow-up hit an error while checking. Nothing moved."));
          return;
        } finally { for (const id of agents) this.stirring.delete(id); }
        await this.deps.store.idle();
      }
    });
  }

  /**
   * The role changed in memory. Nothing that follows from it happens until it is on disk: the briefing, the messages
   * that waited, the old lead's flag. A save that fails is tried again on a timer.
   */
  private async settle(workspaceId: string, handoffId: string, attempt = 0): Promise<void> {
    try {
      await this.deps.store.flush();
      const state = await this.deps.store.snapshot();
      const w = state.workspaces.find(w => w.id === workspaceId);
      const h = w?.handoff;
      this.unsettled.delete(handoffId);
      if (w && h && h.id === handoffId && h.state === "promoted" && w.mainAgentId === h.successor) {
        this.held.add(handoffId);
        if (!h.deliveredAt && !this.queue?.get(handoffItemId(workspaceId, handoffId))) this.enqueueBriefing(workspaceId, h, false);
        await this.queue?.persist();
        if (!this.told.has(handoffId)) {
          this.told.add(handoffId);
          await this.deps.promoted?.(workspaceId, h.from, h.successor).catch(error => warn("couldn't tidy up after a handoff", error));
        }
      }
      await this.observe(state);
      this.queue?.release(HANDOFF_HOLD);
    } catch (error) {
      warn("couldn't save a change of main agent yet; trying again", error);
      this.later(`settle:${handoffId}`, attempt, () => this.lane(workspaceId, () => this.settle(workspaceId, handoffId, attempt + 1)));
    }
  }

  private later(key: string, attempt: number, work: () => Promise<void>): void {
    if (this.stopped || this.retries.has(key)) return;
    this.retries.set(key, this.timers.set(() => { this.retries.delete(key); void this.track(work()); }, HANDOFF_RETRY_MS[Math.min(attempt, HANDOFF_RETRY_MS.length - 1)]!));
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
    }).catch(error => warn("couldn't record a stopped handoff", error));
  }

  // ---- accept, the briefing, rollback -----------------------------------------------------------------------------

  accept(caller: string): Promise<Record<string, unknown>> { return this.answered(() => this.take(caller)); }

  private async take(caller: string): Promise<Record<string, unknown>> {
    const found = (await this.deps.store.snapshot()).workspaces.find(w => w.handoff?.successor === caller);
    if (!found) throw new Refusal("No handoff names you as its successor.");
    return this.lane(found.id, async () => {
      const stands = (w: Workspace) => w.mainAgentId === caller && w.mainGeneration === w.handoff?.promotedGeneration && w.enable_tracking && !w.archived;
      const now = (await this.deps.store.snapshot()).workspaces.find(w => w.id === found.id);
      const h = now?.handoff;
      if (!now || !h || h.successor !== caller) throw new Refusal("No handoff names you as its successor.");
      const already = h.state === "accepted" && now.mainAgentId === caller && now.mainGeneration === h.promotedGeneration;
      if (!already) {
        if (h.state !== "promoted") throw new Refusal(`There's nothing to accept: the handoff is ${h.state.replace("_", " ")}${h.note ? ` (${h.note})` : ""}.`);
        if (!stands(now)) throw new Refusal("The main agent changed since the handoff. Nothing to accept.");
        if (this.unsettled.has(h.id)) throw new Refusal("The handoff isn't saved yet, so there's nothing to accept yet. Wait for the \"Follow-up handoff\" message.");
        if (!await this.received(found.id, h)) throw new Refusal("Follow-up can't see the briefing in your chat yet, so nothing was accepted. It arrives as a message starting \"Follow-up handoff\"; call accept_handoff after reading it.");
        await this.deps.store.mutateWorkspace(found.id, w => {
          const x = w.handoff;
          if (!x || x.id !== h.id || x.state !== "promoted" || !stands(w)) throw new Refusal("The main agent changed since the handoff. Nothing to accept.");
          Object.assign(x, { state: "accepted", briefing: null, deliveredAt: x.deliveredAt ?? this.iso(), updatedAt: this.iso() });
          this.unsettled.add(x.id);
        });
      }
      if (this.unsettled.has(h.id)) await this.settle(found.id, h.id);
      if (this.unsettled.has(h.id)) throw new Refusal("Follow-up couldn't save your accept yet. It keeps trying; call accept_handoff again to confirm.");
      return { accepted: true, previousMainAgentId: h.from, ...(already ? { alreadyAccepted: true } : {}), next: "You are the main agent. Carry on from the briefing; call workspace_status for the workspace's record and sync_workspace before you end your turn." };
    });
  }

  /** Whether the briefing is in the successor's own chat: a queued send, or a call from another turn, doesn't show that. */
  private async received(workspaceId: string, h: Handoff): Promise<boolean> {
    const ids = new Set([stableMessageId(`handoff:${h.id}`), ...(this.queue?.get(handoffItemId(workspaceId, h.id))?.sentIds ?? [])]);
    for (const id of ids) if (await this.deps.host.arrived(h.successor, id, h.updatedAt, `${HANDOFF_PREFIX}${h.id}`).catch(() => null) === true) return true;
    return false;
  }

  /** The queue's `handoff` channel and the main-role rules for every other send. */
  attach(queue: MessageQueue): void {
    this.queue = queue;
    queue.register("handoff", { resolve: item => this.resolveBriefing(item), project: item => this.projectBriefing(item) });
    queue.guard = this.guard;
  }

  private async resolveBriefing(item: QueueItem): Promise<Resolution> {
    let w: Workspace | undefined;
    try { w = (await this.deps.store.snapshot()).workspaces.find(w => w.id === item.ref.workspaceId); }
    catch { return { defer: "Follow-up couldn't read the handoff" }; }
    const h = w?.handoff;
    if (!w || !h || h.id !== item.ref.handoffId) return { cancel: "The handoff is gone." };
    if (this.unsettled.has(h.id)) return { defer: HANDOFF_HOLD };
    if (h.state === "accepted") return { settled: "sent" };
    if (h.state !== "promoted" || w.mainAgentId !== h.successor) return { cancel: `The handoff ended${h.note ? `: ${h.note}` : "."}` };
    let agent: HandoffAgent | null;
    try { agent = await this.deps.host.agent(h.successor); }
    catch { return { defer: "Paseo unreachable" }; }
    if (!agent || agent.archivedAt) return { cancel: SUCCESSOR_GONE };
    return { target: { workspaceId: w.id, recipients: [h.successor] } };
  }

  /** A receipt is recorded. Only a successor that can't take messages gives the role back; silence never does. */
  private async projectBriefing(item: QueueItem, attempt = 0): Promise<void> {
    const { workspaceId, handoffId } = item.ref;
    if (!workspaceId || !handoffId) return;
    if (item.state === "sent") {
      await this.deps.store.mutateWorkspace(workspaceId, w => { if (w.handoff?.id === handoffId && !w.handoff.deliveredAt) w.handoff.deliveredAt = item.envelope?.at ?? this.iso(); })
        .catch(error => { warn("couldn't record the briefing's receipt yet; trying again", error); this.later(`sent:${handoffId}`, attempt, () => this.projectBriefing(item, attempt + 1)); });
    } else if (item.state === "failed" && item.gone || item.state === "cancelled" && item.reason === SUCCESSOR_GONE) await this.rollback(workspaceId, handoffId, item.state === "failed" ? SUCCESSOR_LOST : SUCCESSOR_GONE);
  }

  private rollback(workspaceId: string, handoffId: string, reason: string): Promise<void> {
    return this.lane(workspaceId, () => this.giveBack(workspaceId, handoffId, reason, 0));
  }

  /** Gives the role back to the old lead. Whatever can't be read or saved now is tried again on a timer. */
  private async giveBack(workspaceId: string, handoffId: string, reason: string, attempt: number): Promise<void> {
    const again = () => this.later(`back:${handoffId}`, attempt, () => this.lane(workspaceId, () => this.giveBack(workspaceId, handoffId, reason, attempt + 1)));
    try {
      for (let tries = 1; tries <= COMMIT_TRIES; tries++) {
        if (this.stopped) return;
        const h = (await this.deps.store.snapshot()).workspaces.find(w => w.id === workspaceId)?.handoff;
        if (!h || h.id !== handoffId || h.state !== "promoted" || h.deliveredAt) return;
        // The developer's Retry put the briefing back on its way: what happens to it decides again.
        const retried = () => { const item = this.queue?.get(handoffItemId(workspaceId, handoffId)); return reason === SUCCESSOR_LOST && !!item && item.state !== "failed" && item.state !== "cancelled"; };
        // Not knowing is not "gone": the handoff stays promoted until Paseo answers.
        const [old, successor] = await Promise.all([this.deps.host.agent(h.from), this.deps.host.agent(h.successor)]);
        if (reason === SUCCESSOR_GONE && successor && !successor.archivedAt) {
          // It is back: the briefing goes after all, once the cancelled copy has left the queue.
          if (this.queue?.list().items.some(i => i.id === handoffItemId(workspaceId, handoffId))) again();
          else this.enqueueBriefing(workspaceId, h, true);
          return;
        }
        const done = this.deps.store.commitNow(workspaceId, w => {
          const x = w.handoff;
          // Anyone else's change since (the developer's, another claim) wins.
          if (!x || x.id !== handoffId || x.state !== "promoted" || x.deliveredAt || retried() || w.mainAgentId !== x.successor || w.mainGeneration !== x.promotedGeneration) return false;
          this.unsettled.add(handoffId);
          // Over: nothing to hold for or give back, so Follow-up's ordinary succession takes it from here.
          if (!old || old.archivedAt || old.workspaceId !== w.id) { Object.assign(x, { state: "ended", briefing: null, note: `${reason} The old lead is gone too, so the role stays.`, updatedAt: this.iso() }); return true; }
          setMainAgent(w, x.from, "rollback", this.now(), { reason: `The handoff failed: ${reason}` });
          restore(w, x.from);
          supersede(w, x.successor, x.id, this.iso());
          Object.assign(x, { state: "rolled_back", briefing: null, note: reason, updatedAt: this.iso() });
          return true;
        });
        if (done) { if (done.value) await this.settle(workspaceId, handoffId); return; }
        await this.deps.store.idle();
      }
      again();
    } catch (error) {
      warn("couldn't give the main role back yet; trying again", error);
      again();
    }
  }

  readonly guard: QueueGuard = {
    ready: async () => { await this.deps.store.snapshot(); },
    // Only workspaces that have handed off (or are about to) fence sends; with none, the token never changes.
    token: () => {
      const state = this.deps.store.peek();
      if (!state) return "unread";
      return state.workspaces.flatMap(w => w.handoff ? [`${w.id}:${w.mainGeneration ?? 0}:${this.unsettled.has(w.handoff.id) ? "unsaved" : ""}`] : []).join(" ");
    },
    sending: agentId => this.sending(agentId),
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
      // Nothing goes to either side of a change of role that isn't saved yet.
      const unsaved = (r: string) => workspaces.some(w => w.handoff && this.unsettled.has(w.handoff.id) && (w.handoff.from === r || w.handoff.successor === r));
      const waits = (r: string) => workspaces.some(w => w.handoff?.state === "promoted" && w.handoff.successor === r && w.mainAgentId === r);
      if (recipients[0] && (unsaved(recipients[0]) || waits(recipients[0]))) return { hold: HANDOFF_HOLD };
      recipients = recipients.filter(r => !waits(r) && !unsaved(r));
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
    const run = work.catch(error => warn("an event couldn't be handled", error));
    this.running.add(run);
    void run.finally(() => this.running.delete(run));
    return run;
  }
}
