import { z } from "zod";

// ---------- what a wait waits on (invariant a-waiting-item-names-its-blocker) ----------
//
// A waiting task names its blocker: another agent, CI, or a date. Waiting on the developer is not waiting: it is a
// blocked task with its ask, so it reaches Needs you (server/obligations.ts turns waitingOn "developer" into one). The
// developer is the only person; an agent, a reviewer agent included, is never filed as one. A wait on an agent or CI
// with no progress for WAIT_STALE_HOURS is stale.

/** No progress for this long, and a wait on an agent or CI is stale. */
export const WAIT_STALE_HOURS = 12;
export const WAIT_STALE_MS = WAIT_STALE_HOURS * 3_600_000;
export const WAIT_LABEL_MAX = 80;
const label = z.string().trim().min(1).max(WAIT_LABEL_MAX);
const agentId = z.string().min(1).max(200);

/** What update_obligation takes. "developer" is never stored: it becomes the task's blocked ask. */
export const waitingOnInputSchema = z.strictObject({ kind: z.enum(["agent", "ci", "developer", "date"]), agentId: agentId.optional(), label: label.optional(), until: z.string().trim().min(1).max(40).optional() });
export type WaitingOnInput = z.infer<typeof waitingOnInputSchema>;
/** Stored on a waiting task. `since`: when the wait began or last made progress. */
export const waitingOnSchema = z.object({ kind: z.enum(["agent", "ci", "date"]), agentId: agentId.optional(), label: label.optional(), until: z.string().optional(), since: z.string() });
export type WaitingOn = z.infer<typeof waitingOnSchema>;
/** A wait's identity: everything but when it last moved. */
export type Wait = Omit<WaitingOn, "since">;

/** Checks an input and gives the wait to store. Throws a sentence an agent can act on. */
export function parseWait(input: Omit<WaitingOnInput, "kind"> & { kind: Wait["kind"] }): Wait {
  if (input.agentId !== undefined && input.kind !== "agent") throw new Error("waitingOn.agentId goes with kind \"agent\".");
  if (input.until !== undefined && input.kind !== "date") throw new Error("waitingOn.until goes with kind \"date\".");
  if (input.kind === "agent" && !input.agentId && !input.label) throw new Error("A wait on an agent names it: pass waitingOn.agentId or label.");
  const until = input.kind !== "date" ? undefined : input.until && Number.isFinite(Date.parse(input.until)) ? new Date(Date.parse(input.until)).toISOString() : null;
  if (until === null) throw new Error("A wait on a date needs its day: waitingOn.until=\"YYYY-MM-DD\".");
  return { kind: input.kind, ...(input.agentId ? { agentId: input.agentId } : {}), ...(input.label ? { label: input.label } : {}), ...(until ? { until } : {}) };
}
export const sameWait = (a: Wait | undefined, b: Wait | undefined) => a?.kind === b?.kind && a?.agentId === b?.agentId && a?.label === b?.label && a?.until === b?.until;

type Agents = Readonly<Record<string, { title: string | null; state: "working" | "idle" | "closed" | "archived" }>> | undefined;
type Waiting = { status: string; waitingOn?: WaitingOn; afterPrs: readonly string[] };
type Refs = { taskAgents?: Agents; prs: readonly { key: string; number: number }[] };

/** The task's wait, while it is waiting. */
export const waitOf = (o: Waiting): WaitingOn | null => o.status === "waiting" && o.waitingOn ? o.waitingOn : null;

/** The agent a wait is on: its Paseo title, else the words the waiting agent used for it. */
export function blockerAgent(agents: Agents, id: string | undefined, words?: string): string {
  const live = id ? agents?.[id] : undefined;
  const name = live?.title?.trim() || words || "another agent";
  return live?.state === "archived" ? `${name} (archived)` : name;
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
/** The blocker's name: "Reviewer", "CI for #12", "Jan 9". */
export function blockerName(w: Refs, o: Waiting): string {
  const on = o.waitingOn!;
  if (on.kind === "agent") return blockerAgent(w.taskAgents, on.agentId, on.label);
  if (on.kind === "date") { const d = new Date(on.until!); return `${MONTHS[d.getUTCMonth()]} ${d.getUTCDate()}`; }
  if (on.label) return `CI · ${on.label}`;
  const prs = o.afterPrs.map(key => { const p = w.prs.find(p => p.key === key); return p ? `#${p.number}` : key; });
  return prs.length ? `CI for ${prs.join(", ")}` : "CI";
}

/** No progress since `since` for the bound, and the agent waited on (if one) isn't at work right now. */
export function noProgress(since: string, now: number, agents?: Agents, id?: string): boolean {
  return now - Date.parse(since) >= WAIT_STALE_MS && !(id && agents?.[id]?.state === "working");
}
/** A date ahead is a plan, never stale; a wait on an agent or CI is, after WAIT_STALE_HOURS without progress. */
export function waitStale(w: Pick<Refs, "taskAgents">, o: Waiting, now: number): boolean {
  const on = waitOf(o);
  return !!on && on.kind !== "date" && noProgress(on.since, now, w.taskAgents, on.agentId);
}

/** "Waiting on Reviewer", "Waiting on CI for #12", "Waiting until Jan 9". */
export const waitLine = (w: Refs, o: Waiting) => `Waiting ${o.waitingOn!.kind === "date" ? "until" : "on"} ${blockerName(w, o)}`;
export const staleWaitText = (name: string) => `Stale · waiting on ${name} · no progress in ${WAIT_STALE_HOURS}h`;
/** The row's line, stale or not. */
export const waitText = (w: Refs, o: Waiting, now: number) => waitStale(w, o, now) ? staleWaitText(blockerName(w, o)) : waitLine(w, o);
/** The same after a title: "waiting on Reviewer", "stale, waiting on Reviewer". */
export const waitPhrase = (stale: boolean, line: string) => stale ? `stale, ${line[0]!.toLowerCase()}${line.slice(1)}` : `${line[0]!.toLowerCase()}${line.slice(1)}`;
