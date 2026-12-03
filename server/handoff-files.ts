import { readFile, stat } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { HANDOFF_FILE, agentRecordSchema, handoffConfigSchema, type AgentRecord, type HandoffConfig } from "../shared/handoff";
import { overseerStateSchema } from "../shared/overseer";
import { agentRecordPath } from "./recovery-config";

/**
 * Hand off main's own words for why it won't, or couldn't. Only these ever reach a caller, a log or the record: a
 * host's or a library's error text can quote what it was given, launch environment values included.
 */
export class Refusal extends Error { constructor(message: string) { super(message); this.name = "Refusal"; } }

/**
 * Every file Hand off main reads. Follow-up's own are handoff.json (the developer's settings) and the session-timer
 * record its Claude hook keeps. The rest are Paseo's and Claude's undocumented files, read only on a Paseo version they
 * were checked against (HANDOFF_PASEO_VERSIONS), and always fail closed: a file that is there but can't be read or
 * understood throws, so the handoff refuses. No reason or error here carries a file's content.
 */

const absent = (error: unknown) => (error as NodeJS.ErrnoException).code === "ENOENT";
/** The parsed file, or `missing` when it doesn't exist. Anything else wrong throws without quoting the content. */
async function read<T>(path: string, schema: z.ZodType<T>, missing: T, what: string): Promise<T> {
  let text: string;
  try { text = await readFile(path, "utf8"); }
  catch (error) { if (absent(error)) return missing; throw new Refusal(`${what} couldn't be read`); }
  return parse(text, schema, what);
}
function parse<T>(text: string, schema: z.ZodType<T>, what: string): T {
  let value: unknown;
  try { value = JSON.parse(text); } catch { throw new Refusal(`${what} isn't valid JSON`); }
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw new Refusal(`${what} has a shape this version doesn't know`);
  return parsed.data;
}

/** The developer's settings. No file, or one that can't be read or understood: off. */
export async function readHandoffConfig(directory: string): Promise<{ config: HandoffConfig | null; problem: string | null }> {
  try { return { config: await read<HandoffConfig | null>(join(directory, HANDOFF_FILE), handoffConfigSchema, null, HANDOFF_FILE), problem: null }; }
  catch (error) { return { config: null, problem: error instanceof Refusal ? error.message : `${HANDOFF_FILE} couldn't be read` }; }
}

/** The same read with no await, for the check made right before the role moves: whether this workspace is still allowed. */
export function handoffAllowedNow(directory: string, workspaceId: string): boolean {
  try {
    const config = parse(readFileSync(join(directory, HANDOFF_FILE), "utf8"), handoffConfigSchema, HANDOFF_FILE);
    return config.enable_main_handoff && config.workspaces.includes(workspaceId);
  } catch { return false; }
}

/** The Overseer's agent id, or null when there is no Overseer. Unlike Overseer.state(), an unreadable file throws. */
export async function overseerAgent(directory: string): Promise<string | null> {
  return (await read(join(directory, "overseer.json"), overseerStateSchema.nullable(), null, "the Overseer's record"))?.agentId ?? null;
}

/** The agent's saved record, or null when it is missing, unreadable or has a key this version doesn't know. */
export async function readAgentRecord(paseoHome: string, agent: { id: string; cwd: string }): Promise<AgentRecord | null> {
  try { return await read<AgentRecord | null>(agentRecordPath(paseoHome, agent), agentRecordSchema as z.ZodType<AgentRecord | null>, null, "the saved agent record"); }
  catch { return null; }
}

const subscriptionsSchema = z.array(z.looseObject({ callerAgentId: z.string(), childAgentId: z.string(), serverId: z.string().optional() }));
/** Paseo's finish callbacks naming the agent, as the one waiting or the one waited on (finish-subscriptions.json). */
export async function finishCallbacks(paseoHome: string, agentId: string): Promise<number> {
  const records = await read(join(paseoHome, "finish-subscriptions.json"), subscriptionsSchema, [], "Paseo's finish-callback file");
  return records.filter(r => r.callerAgentId === agentId || !r.serverId && r.childAgentId === agentId).length;
}

const watchGroupsSchema = z.array(z.looseObject({ watchers: z.array(z.looseObject({ agentId: z.string() })) }));
/** Paseo's pull request watches that would message the agent (change-request-watches.json). */
export async function changeRequestWatches(paseoHome: string, agentId: string): Promise<number> {
  const groups = await read(join(paseoHome, "change-request-watches.json"), watchGroupsSchema, [], "Paseo's pull request watch file");
  return groups.filter(g => g.watchers.some(w => w.agentId === agentId)).length;
}

export const cronRecordName = (agentId: string) => `crons-${agentId}.json`;
const cronRecordSchema = z.object({ at: z.number(), count: z.number().int().nonnegative().nullable(), unknown: z.boolean(), background: z.number().int().nonnegative().nullable().default(null) });
/**
 * Claude's session timers (CronCreate, ScheduleWakeup, /loop) and background work as Follow-up's Stop hook last saw
 * them (server/agent-hook.mjs). Null: the hook hasn't reported for this agent; a null field: Claude didn't say.
 */
export async function sessionTimers(directory: string, agentId: string): Promise<z.infer<typeof cronRecordSchema> | null> {
  if (!/^[\w-]+$/.test(agentId)) throw new Refusal("Unsupported agent identity");
  return read(join(directory, "hook-state", cronRecordName(agentId)), cronRecordSchema.nullable(), null, "the session timer record");
}

/** Claude's durable crons for a folder (.claude/scheduled_tasks.json) fire in whichever session of it is open. */
export async function durableTimers(cwd: string): Promise<boolean> {
  const path = join(cwd, ".claude", "scheduled_tasks.json");
  const info = await stat(path).catch(error => { if (absent(error)) return null; throw new Refusal("the folder's scheduled tasks couldn't be read"); });
  if (!info) return false;
  const value = await read<unknown>(path, z.unknown(), null, "the folder's scheduled tasks");
  if (Array.isArray(value)) return value.length > 0;
  const tasks = (value as { tasks?: unknown } | null)?.tasks;
  if (Array.isArray(tasks)) return tasks.length > 0;
  throw new Refusal("the folder's scheduled tasks have a shape this version doesn't know");
}
