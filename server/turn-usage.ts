import type { State } from "../shared/model";
import type { UsageRow, UsageTrigger } from "../shared/usage-record";

/**
 * The turns Follow-up starts in an agent, in the usage record (invariant 203): an Auto-send repair to a main agent, the
 * Overseer's turns and a recovery agent's. Paseo's agent snapshot carries the last turn's usage (`lastUsage`), read once
 * at the turn's end while the agent is live (a snapshot read never loads an agent). A turn the developer started
 * themselves is theirs and isn't recorded; their Send of a repair isn't Follow-up's spend either.
 */
export type TurnCause = { name: "auto-send" | "overseer" | "recovery"; trigger: UsageTrigger; workspaceId: string | null; startedAt: number };

/** A batch sent this long before the turn's start still started it (the send lands, then the turn starts). */
const SEND_SLACK_MS = 60_000;
/** Without a seen turn start (a worker restarted mid-turn), a send this recent counts. */
const UNKNOWN_START_MS = 30 * 60_000;

/** Why this agent's turn ran, when Follow-up started it; null for the developer's own turns. */
export function turnCause(state: Pick<State, "workspaces">, agentId: string, o: { overseerAgentId: string | null; startedAt: number | null; now: number }): TurnCause | null {
  const startedAt = o.startedAt ?? o.now - UNKNOWN_START_MS;
  if (o.overseerAgentId && agentId === o.overseerAgentId) return { name: "overseer", trigger: "developer", workspaceId: null, startedAt };
  for (const w of state.workspaces) {
    for (const b of w.batches) {
      if (b.recipientAgentId !== agentId || !b.sentAt) continue;
      const sent = Date.parse(b.sentAt);
      if (!Number.isFinite(sent) || sent < startedAt - SEND_SLACK_MS || sent > o.now) continue;
      if (b.tasks.length && b.tasks.every(t => t.kind === "inventory")) return { name: "recovery", trigger: "developer", workspaceId: w.id, startedAt };
      if (b.automatic) return { name: "auto-send", trigger: "background", workspaceId: w.id, startedAt };
    }
  }
  return null;
}

type Usage = { inputTokens?: number; cachedInputTokens?: number; outputTokens?: number; totalCostUsd?: number };
const int = (v: unknown) => typeof v === "number" && Number.isFinite(v) && v >= 0 ? Math.round(v) : null;

/** The record's row for one Follow-up-started turn, from the agent's snapshot after it. */
export function turnRow(cause: TurnCause, agent: { provider: string; model?: string | null; lastUsage?: Usage | null }, outcome: { kind: string }, now: number): UsageRow {
  const u = agent.lastUsage ?? null;
  const cost = u && typeof u.totalCostUsd === "number" && Number.isFinite(u.totalCostUsd) && u.totalCostUsd >= 0 ? u.totalCostUsd : null;
  return {
    v: 1, at: new Date(cause.startedAt).toISOString(), kind: "agent-turn", name: cause.name, trigger: cause.trigger,
    provider: agent.provider.slice(0, 80), model: (agent.model ?? "").slice(0, 120), workspaceId: cause.workspaceId,
    ok: outcome.kind === "completed", reason: outcome.kind === "completed" ? null : outcome.kind.slice(0, 40),
    inputTokens: int(u?.inputTokens), cachedInputTokens: int(u?.cachedInputTokens), outputTokens: int(u?.outputTokens), costUsd: cost,
    durationMs: Math.max(0, Math.round(now - cause.startedAt)),
  };
}
