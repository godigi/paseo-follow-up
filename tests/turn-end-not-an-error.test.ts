// Invariant 246, a-turn-end-reminder-is-never-an-error: Follow-up's turn-end reminders never show to the developer as
// an error. Claude Code draws every Stop `decision: "block"` as "Stop hook error occurred" (Paseo shows it under the
// agent's last message), so due tasks ride on the turn-end calls' replies, a well-behaved turn ends with no Stop
// output at all, and the last-resort reminder continues a Claude turn through `additionalContext`, never a block.
import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { scopes } from "../server/scopes";
import { AgentHooks } from "../server/agent-hooks";
import type { Obligation, State, Workspace } from "../shared/model";
import { clock, pr, snapshot, workspace } from "./fixtures";
import { rm } from "./support/store-temp-dir";

const DAY = 86_400_000;
const iso = (ms: number) => new Date(ms).toISOString();
const task = (patch: Partial<Obligation> = {}): Obligation => ({ id: "t1", title: "Check alert emails in staging", status: "pending", afterPrs: ["example/app#1"], dependencyStage: "merged", evidence: "", enable_follow_up: false, revision: 0, ...patch });
const merged = () => pr({ snapshot: snapshot({ state: "MERGED", mergedAt: iso(clock - DAY), mergeCommit: "m1" }) });

async function fixture(t: test.TestContext, w: Workspace) {
  const directory = await mkdtemp(join(tmpdir(), "follow-turn-end-"));
  const hooks = new AgentHooks(directory, "/fixture/client.js", [join(directory, "claude/settings.json"), join(directory, "codex/hooks.json")]);
  await mkdir(join(directory, "claude"));
  await hooks.start();
  t.after(async () => { await hooks.stop(); await rm(directory, { recursive: true, force: true }); });
  await writeFile(join(directory, "scopes.json"), JSON.stringify({ version: 1, agents: scopes({ version: 1, workspaces: [w] } as unknown as State, undefined, Date.now()) }));
  const run = async (event: Record<string, unknown>, env: Record<string, string> = {}) => {
    const child = spawn(process.execPath, [join(directory, "agent-hook.mjs")], { env: { ...process.env, PASEO_AGENT_ID: w.mainAgentId, FOLLOW_UP_RECOVERY: "", FOLLOW_UP_HOOK_IMPORT: "", FOLLOW_UP_PROVIDER: "claude", ...env }, stdio: ["pipe", "pipe", "pipe"] });
    let output = "";
    child.stdout.on("data", c => { output += c; });
    await new Promise<void>((resolve, reject) => { child.once("error", reject); child.once("exit", () => resolve()); child.stdin.end(JSON.stringify({ session_id: "s", ...event })); });
    return output ? JSON.parse(output) as Record<string, unknown> : null;
  };
  // What the worker's sync_workspace handler does: the sync record, then the reply's due tasks.
  const sync = async () => { await hooks.confirm(w.id, w.mainAgentId, "synced"); return hooks.dueFor(w, w.mainAgentId); };
  return { directory, run, sync };
}

test("a turn that ends with due tasks and its turn-end calls ends with no Stop block", async t => {
  const w = workspace({ prs: [merged()], obligations: [task()] });
  const { run, sync } = await fixture(t, w);
  await run({ hook_event_name: "UserPromptSubmit", prompt: "go" });
  const due = await sync();
  assert.match(due ?? "", /^Follow-up: these tasks are due\./, "the sync reply names the due task");
  assert.match(due ?? "", /- Task t1 "Check alert emails in staging": #1 merged\./);
  assert.equal(await run({ hook_event_name: "Stop", stop_hook_active: false }), null, "nothing left for the Stop hook: no block");
  assert.equal(await sync(), undefined, "said once: the next sync's reply doesn't repeat it");
});

test("the last-resort reminder continues a Claude turn without a block; Codex keeps its continuation prompt", async t => {
  const w = workspace({ prs: [merged()], obligations: [] });
  const { run } = await fixture(t, w);
  await run({ hook_event_name: "UserPromptSubmit", prompt: "go" });
  const out = await run({ hook_event_name: "Stop", stop_hook_active: false });
  assert.ok(out, "a turn that skipped sync_workspace is reminded");
  assert.equal(out.decision, undefined, "never decision: block on Claude (shown as \"Stop hook error occurred\")");
  const hso = out.hookSpecificOutput as { hookEventName: string; additionalContext: string };
  assert.equal(hso.hookEventName, "Stop");
  assert.match(hso.additionalContext, /sidebar bookkeeping/);
  assert.equal(await run({ hook_event_name: "Stop", stop_hook_active: true }), null, "never twice in one turn");
  // Codex (its provider, or the turn_id only Codex's Stop input carries) can only continue through a block.
  for (const [env, extra] of [[{ FOLLOW_UP_PROVIDER: "codex" }, {}], [{ FOLLOW_UP_PROVIDER: "" }, { turn_id: "turn-1" }]] as const) {
    await run({ hook_event_name: "UserPromptSubmit", prompt: "again" }, env);
    const codex = await run({ hook_event_name: "Stop", stop_hook_active: false, ...extra }, env);
    assert.equal(codex?.decision, "block");
    assert.match(String(codex?.reason), /sidebar bookkeeping/);
  }
});
