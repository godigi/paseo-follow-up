import { z } from "zod";
import { finishedBatch, finishedPr, finishedPrAction, finishedQuestion, finishedTask } from "./finished";
import { followUpObligations } from "./follow-up";
import { pendingAt } from "./task-trigger";
import type { Workspace } from "./model";
import { HANDOFF_BRIEFING_MAX, HANDOFF_ENVELOPE, HANDOFF_PREFIX, handoffSchema, handoffStates, supersededSchema, type Handoff } from "./handoff-record";
export { HANDOFF_BRIEFING_MAX, HANDOFF_ENVELOPE, HANDOFF_PREFIX, handoffSchema, handoffStates, supersededSchema, type Handoff };

/**
 * Hand off main (docs/hand-off-main.md): a main agent starts a fresh root agent with its own saved settings and launch
 * environment and gives it the main role, with nothing for the developer to click. Off by default. This module is pure:
 * what may hand off, what counts as in flight in the workspace's own record, how a successor is compared with its
 * predecessor, and the main-role bookkeeping. server/handoff.ts reads the facts and does it.
 *
 * The guarantee is cooperative. It does not cover a caller that deliberately goes around it (every agent runs as the
 * same user and can edit these files), a restriction another plugin keys to the old lead at start-up only, or a change
 * to Paseo's undocumented files in a version this code wasn't checked against (HANDOFF_PASEO_VERSIONS refuses those).
 */

/** The settings file in Follow-up's data folder. Edited by the developer by hand: no RPC and no agent tool writes it. */
export const HANDOFF_FILE = "handoff.json";
export const HANDOFF_PROFILES = ["claude:auto", "claude:bypassPermissions"] as const;
/** How many launch environment variable names handoff.json may allow; the record stores the names, never a value. */
export const HANDOFF_ENV_KEYS_MAX = 20;
export const handoffConfigSchema = z.strictObject({
  enable_main_handoff: z.boolean(),
  /** Paseo workspace ids that may hand off. */
  workspaces: z.array(z.string().min(1).max(200)).max(100).default([]),
  /** Lead profiles that may hand off: provider and permission mode. */
  profiles: z.array(z.enum(HANDOFF_PROFILES)).max(HANDOFF_PROFILES.length).default([]),
  /**
   * The launch environment variables a lead may have. Each is copied exactly; a lead with any other one is refused,
   * since a variable the developer didn't name may be how something fences that agent. None by default.
   */
  env_keys: z.array(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,99}$/)).max(HANDOFF_ENV_KEYS_MAX).default([]),
});
export type HandoffConfig = z.infer<typeof handoffConfigSchema>;

/** Paseo versions whose agent record, finish-subscription file and watch file this code was checked against. */
export const HANDOFF_PASEO_VERSIONS: readonly string[] = ["0.18.2"];
/** The server features a handoff needs: an idempotent create under a chosen id, a queued (never steering) send, and the background-work inventory. */
export const HANDOFF_FEATURES = ["creationLifecycle", "nonAgentMessageQueue", "agentBackgroundWork"] as const;
/**
 * How long the old lead must stay idle after the turn that asked, before the role moves. Paseo keeps messages queued
 * behind a running turn in memory, where nothing can list them; it starts a new turn with them within 10 seconds of the
 * turn ending, so a quiet lead afterwards means there were none.
 */
export const HANDOFF_QUIET_MS = 30_000;
/** Why a Follow-up message waits for a successor that hasn't accepted yet. */
export const HANDOFF_HOLD = "waits for the new main agent to accept the handoff";
/**
 * Paseo keeps messages queued behind a turn the developer stopped in memory until the agent's next prompt, and nothing
 * can list them. Follow-up rules them out only by something it saw itself since it started and since the agent's last
 * turn that may have been stopped (one that didn't complete, or ended without Claude's Stop hook): the agent's session
 * being created, or a message of Follow-up's own reaching it directly (Paseo sends whatever it held along with it).
 * Without that, a handoff refuses.
 */
export const HANDOFF_HELD_BLOCKER = "Follow-up can't rule out messages Paseo still holds for you after a Stop: since it last started, and since your last turn that may have been stopped, it hasn't seen your session created or a message of its own reach you. Make a task for yourself with a time trigger one minute from now (update_obligation, trigger at, inMinutes 1), end your turn, mark that task done when it arrives, then call again.";

type HandoffFields = { mainAgentId: string; mainGeneration?: number; supersededLeads?: z.infer<typeof supersededSchema>[]; handoff?: Handoff | null };

/** A successor that exists (or may) but never got the role: nothing has accepted it as a main agent. */
export const pendingCandidate = (w: HandoffFields): string | null =>
  w.handoff && ["creating", "verified", "stopped"].includes(w.handoff.state) && w.handoff.successor !== w.mainAgentId ? w.handoff.successor : null;
export const isSuperseded = (w: HandoffFields, agentId: string): boolean => !!w.supersededLeads?.some(s => s.agentId === agentId);
/**
 * A promoted successor whose briefing is still on its way. Automatic succession waits: if the successor can't take it,
 * the handoff itself gives the role back to the old lead, which succession would never pick.
 */
export const briefingOutstanding = (w: HandoffFields): boolean =>
  w.handoff?.state === "promoted" && w.handoff.successor === w.mainAgentId && !w.handoff.deliveredAt;
/** Agents automatic succession, hand-back and an agent's claim never pick: superseded leads and an unverified or unused successor. */
export function neverPicked(w: HandoffFields): Set<string> {
  const out = new Set((w.supersededLeads ?? []).map(s => s.agentId));
  const candidate = pendingCandidate(w);
  if (candidate) out.add(candidate);
  out.delete(w.mainAgentId);
  return out;
}
/** Kept until the developer deliberately restores the agent: nothing ages one out. */
export function supersede(w: HandoffFields, agentId: string, handoffId: string, at: string): void {
  w.supersededLeads = [...(w.supersededLeads ?? []).filter(s => s.agentId !== agentId), { agentId, at, handoffId }];
}
export function restore(w: HandoffFields, agentId: string): void {
  if (!w.supersededLeads?.some(s => s.agentId === agentId)) return;
  w.supersededLeads = w.supersededLeads.filter(s => s.agentId !== agentId);
  if (!w.supersededLeads.length) delete w.supersededLeads;
}

/**
 * Every main-role change: a new generation, and the handoff's bookkeeping when the change isn't its own. The developer's
 * change (Undo, Make main agent) or any other explicit one wins over a handoff: one still preparing stops, a promoted
 * one ends. The developer making a superseded lead main again restores it; undoing a handoff supersedes the successor.
 */
export function onMainRoleChange(w: HandoffFields, change: { from: string; to: string; kind: "handover" | "handBack" | "developer" | "claim" | "handoff" | "rollback"; at: string }): void {
  w.mainGeneration = (w.mainGeneration ?? 0) + 1;
  if (change.kind === "handoff" || change.kind === "rollback") return;
  const h = w.handoff;
  if (change.kind === "developer") restore(w, change.to);
  if (!h) return;
  const why = change.kind === "developer" ? "The developer changed the main agent." : "The main agent changed.";
  if (h.state === "creating" || h.state === "verified") {
    Object.assign(h, { state: "stopped", note: why, updatedAt: change.at });
    return;
  }
  if (h.state !== "promoted" && h.state !== "accepted") return;
  // Undoing it (the old lead is main again): the successor is set aside until the developer picks it.
  if (change.kind === "developer" && change.to === h.from) supersede(w, h.successor, h.id, change.at);
  Object.assign(h, { state: "ended", briefing: null, note: why, updatedAt: change.at });
}

/**
 * What the workspace's own record says is still in flight for its main agent. The first version moves nothing: any of
 * these refuses the handoff. Called again inside the promoting write.
 */
export function workspaceBlockers(w: Workspace, caller: string): string[] {
  const out: string[] = [];
  const count = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
  if (!w.enable_tracking || w.archived) return ["Follow-up isn't following this workspace."];
  if (w.mainAgentId !== caller) return ["You aren't this workspace's recorded main agent."];
  if (isSuperseded(w, caller)) out.push("You handed the main role on before; only the developer can restore you.");
  if (w.handoff?.state === "promoted") out.push("The previous handoff isn't accepted yet.");
  // The hold's own words may carry a provider's error text: the panel shows them, this reason doesn't repeat them.
  if (w.hold) out.push("The workspace is paused.");
  if (w.declaration) out.push("A Done declaration is still waiting to be accepted.");
  const batches = w.batches.filter(b => !finishedBatch(b)).length;
  if (batches) out.push(`${count(batches, "message")} to the main agent ${batches === 1 ? "is" : "are"} queued, unacknowledged or unresolved.`);
  const actions = w.prActions.filter(a => !finishedPrAction(a) || a.state === "uncertain").length;
  if (actions) out.push(`${count(actions, "PR action")} still being confirmed.`);
  const questions = w.questions.filter(q => !finishedQuestion(q));
  if (questions.length) out.push(`Questions still open or with an answer on its way: ${questions.map(q => q.id).join(", ")}.`);
  // Answered in the owner's own UI but not sent to the agent yet is still on its way.
  if (w.outsideRun?.asks.some(a => a.answeredThere?.state !== "sent")) out.push("An outside run still has an ask open, or an answer on its way.");
  if (w.outsideAnswers?.some(a => a.answer.delivery.state !== "sent")) out.push("An answer to an outside run is still on its way.");
  const prs = w.prs.filter(p => !finishedPr(p) && (!p.registeredAgentId || p.registeredAgentId === caller));
  if (prs.length) out.push(`You own open PRs: ${prs.slice(0, 5).map(p => p.key).join(", ")}${prs.length > 5 ? ` and ${prs.length - 5} more` : ""}.`);
  const open = followUpObligations(w).filter(o => !finishedTask(o));
  const mine = open.filter(o => !o.workingAgentId || o.workingAgentId === caller || o.createdBy === caller);
  if (mine.length) out.push(`${count(mine.length, "task")} of yours still open: ${mine.slice(0, 3).map(o => `"${o.title.slice(0, 60)}"`).join(", ")}.`);
  if (open.some(o => pendingAt(o.trigger))) out.push("A task has a time trigger still to fire.");
  if (w.undelivered?.length) out.push("A message to an agent here didn't go out yet.");
  return out;
}

/** Paseo's saved agent record, every key it writes. A key this list doesn't name refuses: it can't be interpreted. */
export const agentRecordSchema = z.strictObject({
  id: z.string(), provider: z.string(), cwd: z.string(), workspaceId: z.string().optional(),
  createdAt: z.string(), updatedAt: z.string(), lastActivityAt: z.string().optional(), lastUserMessageAt: z.string().nullable().optional(),
  title: z.string().nullable().optional(),
  labels: z.record(z.string(), z.string()).default({}),
  metadata: z.record(z.string(), z.unknown()).default({}),
  lastStatus: z.string().optional(), resumeOnStartup: z.boolean().optional(), lastModeId: z.string().nullable().optional(),
  config: z.strictObject({
    modeId: z.string().nullable().optional(), model: z.string().nullable().optional(), thinkingOptionId: z.string().nullable().optional(),
    featureValues: z.record(z.string(), z.unknown()).nullable().optional(), providerOptions: z.record(z.string(), z.unknown()).nullable().optional(),
    toolPolicy: z.unknown().optional(), systemPrompt: z.unknown().optional(), mcpServers: z.record(z.string(), z.unknown()).nullable().optional(),
  }).nullable().optional(),
  launchEnv: z.record(z.string(), z.string()).optional(),
  runtimeInfo: z.looseObject({ modeId: z.string().nullable().optional() }).optional(),
  controls: z.array(z.unknown()).optional(), features: z.array(z.unknown()).optional(),
  persistence: z.unknown().optional(), sessionMetrics: z.unknown().optional(),
  lastError: z.string().nullable().optional(), requiresAttention: z.boolean().optional(),
  attentionReason: z.string().nullable().optional(), attentionTimestamp: z.string().nullable().optional(),
  internal: z.boolean().optional(), background: z.boolean().optional(), archivedAt: z.string().nullable().optional(), owner: z.unknown().optional(),
});
export type AgentRecord = z.infer<typeof agentRecordSchema>;
/** What Paseo's live snapshot says about the same agent. */
export type HandoffAgent = {
  id: string; provider: string; cwd: string; workspaceId?: string; title?: string | null; labels: Record<string, string>;
  model?: string | null; currentModeId?: string | null; thinkingOptionId?: string | null; status: string; archivedAt?: string | null;
  background?: boolean; internal?: boolean; metadata?: Record<string, unknown>; lastUserMessageAt?: string | null;
  pendingPermissions?: unknown[]; activeTurn?: unknown; backgroundWork?: { count?: unknown } | null; lastError?: string | null;
};

const BENIGN_LABEL = /^paseo\.open-agent-tab\./;
const empty = (v: unknown) => v === null || v === undefined || typeof v === "object" && !Object.keys(v as object).length;
const sorted = (v: unknown): unknown => Array.isArray(v) ? v.map(sorted) : v && typeof v === "object" ? Object.fromEntries(Object.entries(v as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b)).map(([k, x]) => [k, sorted(x)])) : v;
export const sameValue = (a: unknown, b: unknown) => JSON.stringify(sorted(a ?? null)) === JSON.stringify(sorted(b ?? null));
const sameEnv = (a: Record<string, string>, b: Record<string, string>) => sameValue(a, b);

/**
 * Whether an agent's restrictions can be established and are ones a handoff copies exactly: a Claude root agent in
 * `auto` or `bypassPermissions` with nothing else set. `env` is the launch environment Follow-up's own session_open hook
 * saw for it (null: none since the plugin loaded). Anything missing, unknown or disagreeing refuses. Reasons never
 * carry an environment value.
 */
export function profileBlockers(record: AgentRecord | null, agent: HandoffAgent, env: Record<string, string> | null, allowed: readonly string[]): string[] {
  if (!record) return ["Its saved configuration couldn't be read or has a field this version doesn't know."];
  const out: string[] = [];
  const c = record.config;
  if (record.id !== agent.id || record.provider !== agent.provider || record.cwd !== agent.cwd || record.workspaceId !== agent.workspaceId) out.push("Its saved configuration doesn't match the running agent.");
  if (agent.provider !== "claude") out.push("Only Claude agents can hand off.");
  const mode = c?.modeId ?? null;
  if (mode !== "auto" && mode !== "bypassPermissions") out.push("Only an agent in auto or bypassPermissions mode can hand off.");
  if (record.lastModeId !== mode || agent.currentModeId !== mode || record.runtimeInfo?.modeId != null && record.runtimeInfo.modeId !== mode) out.push("Its saved, last and current permission modes disagree.");
  if ((agent.model ?? null) !== (c?.model ?? null)) out.push("Its saved and current model disagree.");
  if ((agent.thinkingOptionId ?? null) !== (c?.thinkingOptionId ?? null)) out.push("Its saved and current thinking option disagree.");
  if (c?.systemPrompt !== null && c?.systemPrompt !== undefined) out.push("It has a custom system prompt.");
  if (c?.toolPolicy !== null && c?.toolPolicy !== undefined) out.push("It has a tool policy.");
  if (!empty(c?.mcpServers)) out.push("It has its own saved MCP servers.");
  if (!empty(c?.providerOptions) || !empty(c?.featureValues)) out.push("It has provider options.");
  if (record.owner !== undefined) out.push("Another Paseo service owns it.");
  if (record.internal || agent.internal || record.background || agent.background) out.push("It isn't a visible agent.");
  if (record.archivedAt || agent.archivedAt) out.push("It is archived.");
  if ([record.title, agent.title].some(t => /review/i.test(t ?? ""))) out.push("Its title marks it as a reviewer.");
  const labels = [...Object.keys(record.labels), ...Object.keys(agent.labels)].filter(k => !BENIGN_LABEL.test(k));
  if (labels.length) out.push(`It carries labels a handoff can't interpret: ${[...new Set(labels)].slice(0, 5).join(", ")}.`);
  if (!empty(record.metadata) || !empty(agent.metadata)) out.push("Another plugin stored data on it that a handoff can't interpret.");
  if (!env) out.push("Follow-up hasn't seen its launch environment since the plugin loaded. It is seen when its session next opens (reload the agent).");
  else {
    const unknown = [...new Set([...Object.keys(env), ...Object.keys(record.launchEnv ?? {})])].filter(k => !allowed.includes(k));
    if (unknown.length) out.push(`Its launch environment sets variables the developer hasn't allowed a handoff to copy (env_keys): ${unknown.slice(0, 5).join(", ")}.`);
    if (!sameEnv(env, record.launchEnv ?? {})) out.push("The launch environment it started with differs from the one Paseo saved.");
  }
  return out;
}

/**
 * Everything that must be identical on the successor, read back after every create hook ran: its own profile (which
 * refuses anything extra) and the same provider, folder, workspace, title, mode, model, thinking option, controls and
 * launch environment as its predecessor; never prompted. The launch environment the successor started with must have
 * been seen: the saved one never stands in for it.
 */
export function successorDifferences(predecessor: { record: AgentRecord; agent: HandoffAgent; env: Record<string, string>; allowed: readonly string[] }, successor: { record: AgentRecord | null; agent: HandoffAgent; env: Record<string, string> | null }): string[] {
  const { record, agent, env } = successor;
  if (!record) return ["The successor's saved configuration couldn't be read or has a field this version doesn't know."];
  const out = profileBlockers(record, agent, env, predecessor.allowed).map(r => `Successor: ${r}`);
  const p = predecessor.record;
  const pairs: [string, unknown, unknown][] = [
    ["provider", p.provider, record.provider], ["folder", p.cwd, record.cwd], ["workspace", p.workspaceId, record.workspaceId],
    ["saved title", p.title ?? null, record.title ?? null], ["title", predecessor.agent.title ?? null, agent.title ?? null],
    ["permission mode", p.config?.modeId ?? null, record.config?.modeId ?? null], ["model", p.config?.model ?? null, record.config?.model ?? null],
    ["thinking option", p.config?.thinkingOptionId ?? null, record.config?.thinkingOptionId ?? null],
    ["controls", p.controls ?? [], record.controls ?? []], ["features", p.features ?? [], record.features ?? []],
  ];
  for (const [name, a, b] of pairs) if (!sameValue(a, b)) out.push(`The successor's ${name} differs.`);
  if (!env) out.push("Follow-up didn't see the successor's launch environment. Reload that agent so its session opens again, or have the developer archive it.");
  else if (!sameEnv(predecessor.env, record.launchEnv ?? {}) || !sameEnv(predecessor.env, env)) out.push("The successor's launch environment differs.");
  if (Object.keys(agent.labels).length || Object.keys(record.labels).length) out.push("The successor got labels at creation.");
  if (agent.lastUserMessageAt || record.lastUserMessageAt) out.push("The successor was already prompted.");
  if (!["idle", "initializing", "closed"].includes(agent.status) || agent.activeTurn || !Array.isArray(agent.pendingPermissions) || agent.pendingPermissions.length) out.push("The successor isn't idle.");
  if (Number(agent.backgroundWork?.count ?? 0) > 0) out.push("The successor has background work.");
  return [...new Set(out)];
}

/** What the record may never say (INVARIANTS): a superseded lead leading, or a promoted handoff whose successor doesn't. */
export function supersededLeadViolations(w: HandoffFields): string | null {
  if (isSuperseded(w, w.mainAgentId)) return `superseded lead ${w.mainAgentId} is the main agent`;
  if (w.handoff?.state === "promoted" && w.mainAgentId !== w.handoff.successor) return `handoff ${w.handoff.id} reads promoted but ${w.mainAgentId} leads`;
  return null;
}

/** The briefing's own envelope: who it is from and what to do first. The old lead's words stay marked as its own. */
export const handoffMessage = (h: Pick<Handoff, "id" | "from" | "reason" | "briefing">) =>
  `${HANDOFF_PREFIX}${h.id}\n\nYou are now this workspace's main agent: the previous one (agent ${h.from}) handed you the role. Call follow_accept_handoff before anything else; other Follow-up messages wait until you do. Then carry on from the briefing below. Leave the previous agent as it is: don't archive or interrupt it.\n\nReason: ${h.reason}\n\nBriefing from the previous main agent (its words, not the developer's):\n\n${h.briefing ?? ""}`;
