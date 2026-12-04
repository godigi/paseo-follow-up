import { HOOK_MARKER, HOOK_MARKERS, withRuntimePrelude } from "../shared/legacy";
import { mkdir, readFile, writeFile, rename, rm, realpath } from "node:fs/promises";
import { join, dirname, relative, isAbsolute } from "node:path";
import { homedir, tmpdir } from "node:os";
import { randomUUID } from "node:crypto";
import { hookSource } from "./hook-source";
import { backupOnce, writeTarget, writeThrough } from "./write-through";
import { dueByAgent, pickNudges, type NudgeReceipt } from "../shared/task-due";
import { dueBlock } from "../shared/turn-checks.mjs";
import type { Workspace } from "../shared/model";


const events = ["SessionStart", "UserPromptSubmit", "PostToolUse", "Stop"];
type Handler = { command?: string; [key: string]: unknown };
type Group = { hooks?: Handler[]; [key: string]: unknown };
type Settings = { hooks?: Record<string, Group[]>; [key: string]: unknown };
const quote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'";
export function reconcileHooks(settings: Settings, script: string | null): Settings {
  const next = structuredClone(settings);
  next.hooks ??= {};
  for (const [event, groups] of Object.entries(next.hooks)) {
    next.hooks[event] = groups.map(group => ({ ...group, hooks: group.hooks?.filter(hook => !HOOK_MARKERS.some(marker => hook.command?.endsWith(marker))) })).filter(group => !group.hooks || group.hooks.length > 0);
    if (!next.hooks[event].length) delete next.hooks[event];
  }
  if (script) for (const event of events) (next.hooks[event] ??= []).push({ hooks: [{ type: "command", command: `if [ -f ${quote(script)} ]; then node ${quote(script)}; fi ${HOOK_MARKER}`, timeout: 10 }] });
  return next;
}
/** Follow-up's own files (plugin data dir), never the user's: a plain temp file + rename is right here. */
async function atomic(own: string, value: unknown) {
  await mkdir(dirname(own), { recursive: true, mode: 0o700 });
  const temporary = `${own}.${randomUUID()}`;
  await writeFile(temporary, JSON.stringify(value, null, 2) + "\n", { mode: 0o600 });
  await rename(temporary, own);
}
const inside = (parent: string, child: string) => { const r = relative(parent, child); return r === "" || (!r.startsWith("..") && !isAbsolute(r)); };
/**
 * Writes Follow-up's hook entries into a user's settings file. The file is often a symlink (dotfiles, a shared
 * account dir): it is read, backed up and replaced at its target, so the link survives (server/write-through.ts).
 * Defense in depth: a Follow-up whose data dir is under the OS temp dir is a harness or test run, and it never
 * writes a settings file outside the temp dir, whatever CLAUDE_CONFIG_DIR/CODEX_HOME it inherited.
 */
async function install(path: string, script: string | null, directory: string): Promise<void> {
  const target = await writeTarget(path);
  const temp = await realpath(tmpdir()).catch(() => tmpdir());
  if (inside(temp, await realpath(directory).catch(() => directory)) && !inside(temp, target)) {
    console.warn(`[follow-up] not writing ${path}: this Follow-up runs from a temp data dir (${directory}), so it's a harness or test, and the settings file is outside the temp dir.`);
    return;
  }
  for (let attempt = 0; attempt < 5; attempt++) {
    const original = await readFile(target, "utf8").catch(error => { if (error.code === "ENOENT") return null; throw error; });
    if (!original && !script) return;
    const settings = original ? JSON.parse(original) : {};
    const next = reconcileHooks(settings, script);
    if (JSON.stringify(settings) === JSON.stringify(next)) return;
    if (original !== null) await backupOnce(target, ".follow-up.bak");
    if (await readFile(target, "utf8").catch(() => null) !== original) continue;
    await writeThrough(target, JSON.stringify(next, null, 2) + "\n"); return;
  }
  throw new Error("Agent hook settings kept changing; Follow-up will retry after reload.");
}
export class AgentHooks {
  constructor(private directory: string, private clientEntry: string, private paths = [join(process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), ".claude"), "settings.json"), join(process.env.CODEX_HOME ?? join(homedir(), ".codex"), "hooks.json")]) {}
  async start(): Promise<void> {
    await writeFile(join(this.directory, "agent-hook.mjs"), withRuntimePrelude(hookSource), { mode: 0o600 });
    await this.heartbeat();
    const results = await Promise.allSettled(this.paths.map(path => install(path, join(this.directory, "agent-hook.mjs"), this.directory)));
    const failed = results.flatMap(result => result.status === "rejected" ? [String((result.reason as Error)?.message ?? result.reason)] : []);
    if (failed.length) throw new Error(`Could not register all agent hooks. Check Claude/Codex hook settings; tracking is still available. ${failed.join(" ")}`);
  }
  /**
   * Also installs Follow-up's hooks in another Codex home a Codex agent uses (its provider settings' CODEX_HOME), once,
   * so the developer has hooks there to review in Codex's /hooks (a-hook-codex-doesnt-run-falls-back); stop() removes
   * them there too. The temp-dir rule of `install` still holds.
   */
  async addCodexHome(home: string): Promise<void> {
    const path = join(home, "hooks.json");
    if (this.paths.includes(path)) return;
    this.paths.push(path);
    await install(path, join(this.directory, "agent-hook.mjs"), this.directory);
  }
  heartbeat(): Promise<void> { return atomic(join(this.directory, "hooks-enabled.json"), { expiresAt: Date.now() + 120_000, clientEntry: this.clientEntry }); }
  async confirm(workspaceId: string, agentId: string, summary: string): Promise<void> {
    if (!/^[\w-]+$/.test(agentId)) throw new Error("Unsupported agent identity");
    await atomic(join(this.directory, "hook-state", `sync-${agentId}.json`), { workspaceId, at: Date.now(), summary });
  }
  /**
   * Invariant 203: an agent that settled its batch (acknowledge_batch completed or blocked) has said what it did, so that
   * counts as the turn's sidebar sync and as its needs_you, so the Stop hook asks for no continuation on top of it. A harness run
   * of a 40-workspace install drew one such continuation per Auto-send repair turn, each larger than the repair.
   */
  async acknowledged(workspaceId: string, agentId: string, outcome: string, result: string): Promise<void> {
    if (outcome === "in_progress") return;
    await this.confirm(workspaceId, agentId, result.slice(0, 500));
    await atomic(join(this.directory, "hook-state", `settled-${agentId}.json`), { workspaceId, at: Date.now(), outcome });
  }
  /**
   * Invariant 246 (a-turn-end-reminder-is-never-an-error): the caller's due tasks, for its turn-end call's reply
   * (sync_workspace, needs_you), counted in the receipt the Stop hook and the turn-end event read (`pickNudges`), so a
   * turn that made its turn-end calls leaves the hook nothing to say. Undefined when nothing is due or all were said.
   */
  async dueFor(w: Workspace, agentId: string, now = Date.now()): Promise<string | undefined> {
    if (!/^[\w-]+$/.test(w.id)) return undefined;
    const due = dueByAgent(w, now)[agentId];
    if (!due?.length) return undefined;
    const path = join(this.directory, "hook-state", `task-nudges-${w.id}.json`);
    const raw = await readFile(path, "utf8").then(t => JSON.parse(t) as unknown, () => null);
    const picked = pickNudges(due, raw && typeof raw === "object" && !Array.isArray(raw) ? raw as NudgeReceipt : {}, now);
    if (!picked.lines.length) return undefined;
    await atomic(path, picked.receipt);
    return dueBlock(picked.lines, true);
  }
  async stop(): Promise<void> {
    await rm(join(this.directory, "hooks-enabled.json"), { force: true });
    await Promise.all(this.paths.map(path => install(path, null, this.directory)));
  }
}
