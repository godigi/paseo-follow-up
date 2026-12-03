// Hand off main on a real Paseo daemon (docs/hand-off-main.md). Starts an isolated daemon (never the user's) whose
// Claude provider runs scripts/fake-claude-handoff.mjs (a stand-in: no model runs, so what a model would do isn't
// checked), installs the packed plugin and drives synthetic agents:
//   1. a message queued behind the lead's turn stops the handoff (nothing moves);
//   2. a second try picks the same successor up and moves the role once the lead stays idle;
//   3. a new workspace message (a task's time trigger) reaches the successor with no card and no click;
//   4. the old lead is archived by hand: the successor stays and gets a second message, and can ask for its own handoff
//      without being reopened;
//   5. a lead in plan mode, and one with an environment variable a handoff doesn't copy, get no successor;
//   6. no launch environment value is anywhere in Follow-up's data.
//
//   node scripts/check-handoff.mjs [--keep]
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, mkdir, readFile, readdir, writeFile, rm, copyFile } from "node:fs/promises";
import { join, dirname } from "node:path";
import { tmpdir } from "node:os";
import { createServer } from "node:net";
import { openSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import { harness, spawnDaemon, waitUntil, whichPaseo } from "./harness.mjs";
import { harnessEnv, harnessConfig } from "./harness-env.mjs";
await harness();
// The installed Paseo's own client, as a real plugin worker loads it: the repository's older one drops newer server
// features (nonAgentMessageQueue) and can't queue a message behind a running turn.
const host = createRequire(realpathSync(whichPaseo()));
const load = name => import(pathToFileURL(host.resolve(name)).href);
const { DaemonClient } = await load("@getpaseo/client/internal/daemon-client");
const { createPaseoApi } = await load("@getpaseo/client");

const exec = promisify(execFile);
const version = (await exec("paseo", ["--version"], { timeout: 30_000 })).stdout.trim();
const sleep = ms => new Promise(r => setTimeout(r, ms));
const SECRET = "synthetic-value-7f3a";
const root = await mkdtemp(join(tmpdir(), "follow-handoff-"));
const home = join(root, "home"), plugin = join(root, "plugin"), fake = join(root, "fake-claude.mjs");
const data = join(home, "plugin-data/follow-up"), claudeHome = join(home, ".claude");
const free = async () => { const s = createServer(); await new Promise(r => s.listen(0, "127.0.0.1", r)); const p = s.address().port; await new Promise(r => s.close(r)); return p; };
const port = await free(); assert.notEqual(port, 6767);
const url = `ws://127.0.0.1:${port}/ws`;
const env = harnessEnv(root, { home, set: { PASEO_DAEMON_URL: url, PASEO_RELAY_ENABLED: "false" } });
const cli = async (...args) => JSON.parse((await exec("paseo", ["--home", home, "--json", ...args], { env, timeout: 120_000, maxBuffer: 8 << 20 })).stdout);
let daemon = null, client = null;
const receipts = async () => (await readFile(join(claudeHome, "fake-receipts.jsonl"), "utf8").catch(() => "")).split("\n").filter(Boolean).map(l => JSON.parse(l));
const step = text => console.log(`check-handoff: ${text}`);

try {
  await mkdir(home, { recursive: true }); await mkdir(plugin); await mkdir(claudeHome, { recursive: true });
  await copyFile(join(dirname(fileURLToPath(import.meta.url)), "fake-claude-handoff.mjs"), fake);
  await writeFile(join(home, "config.json"), JSON.stringify(harnessConfig({ port, mcp: true, providers: { claude: { command: [process.execPath, fake] } } })));
  const packed = JSON.parse((await exec("npm", ["pack", "--json", "--pack-destination", root], { timeout: 60_000 })).stdout)[0];
  await exec("tar", ["-xzf", join(root, packed.filename), "--strip-components=1", "-C", plugin]);
  const log = openSync(join(root, "daemon.log"), "a");
  daemon = spawnDaemon(["daemon", "run", "--home", home], { env, stdio: ["ignore", log, log] });
  await waitUntil("the isolated daemon starts", async () => { assert.equal(daemon.exitCode, null, "isolated daemon exited"); return cli("workspace", "ls").then(() => true, () => false); }, { baseMs: 60_000 });
  client = new DaemonClient({ url, clientId: "follow-handoff-check", clientType: "cli", reconnect: { enabled: false }, suppressSendErrors: true }); await client.connect();
  await cli("plugin", "install", plugin);
  const info = client.getLastServerInfoMessage();
  step(`Paseo ${version}, server ${info.version}: creationLifecycle=${info.features.creationLifecycle} nonAgentMessageQueue=${info.features.nonAgentMessageQueue} agentBackgroundWork=${info.features.agentBackgroundWork}`);
  await waitUntil("Follow-up is up with its hooks", async () => JSON.parse(await readFile(join(data, "hooks-enabled.json"), "utf8").catch(() => "{}")).expiresAt > Date.now(), { baseMs: 60_000 });
  const api = createPaseoApi(client);
  const rpc = (method, input) => client.invokePluginRpc("follow-up", method, input);
  const workspace = async (title, dir) => { const path = join(root, "projects", dir); await mkdir(path, { recursive: true }); return api.workspaces.create({ title, source: { kind: "directory", path } }); };
  const get = async id => (await rpc("follow.get", { workspaceId: id })).workspace;
  const agent = async id => (await client.fetchAgent(id))?.agent;
  const idle = id => waitUntil("the agent is idle", async () => { const a = await agent(id); return a.status === "idle" && a; }, { baseMs: 60_000 });
  const got = (id, text) => waitUntil(`${text} reaches the agent`, async () => (await receipts()).find(r => r.agentId === id && r.text.includes(text)), { baseMs: 200_000, everyMs: 1_000 });

  const w = await workspace("Synthetic handoff workspace", "quiet");
  const plain = await workspace("Synthetic plan-mode workspace", "plan");
  const fenced = await workspace("Synthetic fenced workspace", "fenced");
  await writeFile(join(data, "handoff.json"), JSON.stringify({ enable_main_handoff: true, workspaces: [w.id, plain.id, fenced.id], profiles: ["claude:auto", "claude:bypassPermissions"], env_keys: ["SYNTHETIC_COPIED"] }));
  const lead = (await w.agents.create({ config: { provider: "claude/haiku", modeId: "auto" }, title: "Synthetic lead", env: { SYNTHETIC_COPIED: SECRET }, prompt: "Synthetic hello" })).id;
  await got(lead, "Synthetic hello"); await idle(lead);
  await waitUntil("the lead is the tracked main", async () => (await get(w.id).catch(() => null))?.mainAgentId === lead, { baseMs: 60_000 });
  await waitUntil("the Stop hook reported the lead's session timers", async () => readFile(join(data, "hook-state", `crons-${lead}.json`), "utf8").then(() => true, () => false), { baseMs: 30_000 });

  // 1. A message queued behind the turn: only observable once the turn ends.
  await client.sendAgentMessage(lead, "HANDOFF-NOW SLOW");
  const first = await waitUntil("the successor is made", async () => { const h = (await get(w.id)).handoff; return h?.state === "verified" && h; }, { baseMs: 60_000 });
  await client.sendAgentMessage(lead, "Queued behind the turn", { activeTurnBehavior: "queue" });
  await got(lead, "Queued behind the turn");
  const stopped = await waitUntil("the handoff stops", async () => { const x = await get(w.id); return x.handoff?.state === "stopped" && x; }, { baseMs: 60_000 });
  assert.equal(stopped.mainAgentId, lead, "nothing moved");
  step(`queued message behind the turn: stopped ("${stopped.handoff.note}"), the lead still leads`);
  await idle(lead);

  // 2. A quiet lead: the same successor, and the role moves.
  const asked = Date.now();
  await client.sendAgentMessage(lead, "HANDOFF-NOW");
  const moved = await waitUntil("the role moves and is accepted", async () => { const x = await get(w.id); if (x.handoff?.state === "stopped" && Date.now() - asked > 15_000) throw new Error(`stopped: ${x.handoff.note}\n${JSON.stringify((await receipts()).at(-1), null, 1)}`); return x.handoff?.state === "accepted" && x; }, { baseMs: 150_000, everyMs: 1_000 });
  const successor = moved.mainAgentId;
  assert.equal(successor, first.successor, "two calls made one successor");
  assert.ok(Date.now() - asked >= 30_000, "only after the quiet window");
  assert.equal((await client.fetchAgents({ page: { limit: 100 } })).entries.filter(e => e.agent.workspaceId === w.id).length, 2, "exactly one successor");
  const snapshot = await agent(successor);
  assert.equal(snapshot.labels["paseo.parent-agent-id"], undefined, "a root agent");
  assert.equal(snapshot.currentModeId, "auto");
  const record = async id => { for (const dir of await readdir(join(home, "agents"))) { const text = await readFile(join(home, "agents", dir, `${id}.json`), "utf8").catch(() => null); if (text) return JSON.parse(text); } throw new Error(`no record for ${id}`); };
  const [a, b] = [await record(lead), await record(successor)];
  assert.deepEqual(b.launchEnv, a.launchEnv, "the exact launch environment");
  assert.deepEqual([b.config?.modeId, b.config?.model, b.config?.thinkingOptionId ?? null], [a.config?.modeId, a.config?.model, a.config?.thinkingOptionId ?? null]);
  const briefing = await got(successor, "Follow-up handoff ");
  assert.equal(briefing.calls[0].name, "follow_accept_handoff");
  assert.equal(briefing.calls[0].isError, false, briefing.calls[0].text);
  assert.equal(briefing.calls[1].isError, false, briefing.calls[1].text);
  step("quiet lead: one root successor with the same settings and environment leads, and accepted the briefing");

  // 3. A new workspace message reaches the successor with nothing to click.
  await got(successor, "Synthetic first check-in");
  const needs = (await rpc("follow.inbox-list", {})).rows?.filter(r => r.workspaceId === w.id && r.needs) ?? [];
  assert.deepEqual(needs.map(r => r.agentId).filter(id => id === lead), [], `no row asks the developer about the old lead: ${JSON.stringify(needs.map(r => r.needs))}`);
  step("a task's time trigger reached the successor, with no card and no click");

  // 4. Archive the synthetic predecessor: the successor stays and gets a second message.
  await client.archiveAgent(lead);
  await got(successor, "Another look after the old lead is archived");
  assert.ok(!(await agent(successor)).archivedAt, "the successor stays");
  assert.equal((await get(w.id)).mainAgentId, successor);
  step("after the old lead was archived, the successor stayed and got the second message");

  // A second generation needs no reopening: the successor has the tools and its launch environment was seen when Paseo
  // created it. Its only blockers are the tasks it now owns.
  await idle(successor);
  await client.sendAgentMessage(successor, "TRY-PLAN");
  const again = JSON.parse((await got(successor, "TRY-PLAN")).calls[0].text);
  assert.ok(again.blockers.length && again.blockers.every(b => /task|time trigger/.test(b)), `the successor's own blockers: ${JSON.stringify(again.blockers)}`);
  step("the successor can ask for its own handoff without being reopened; only its open tasks block it");

  // 5. A restricted lead gets no successor.
  for (const [ws, options, expected] of [
    [plain, { config: { provider: "claude/haiku", modeId: "plan" }, env: { SYNTHETIC_COPIED: SECRET } }, /auto or bypassPermissions/],
    [fenced, { config: { provider: "claude/haiku", modeId: "auto" }, env: { SYNTHETIC_FENCE: SECRET } }, /env_keys\): SYNTHETIC_FENCE/],
  ]) {
    const restricted = (await ws.agents.create({ ...options, title: "Synthetic restricted lead", prompt: "Synthetic hello" })).id;
    await got(restricted, "Synthetic hello"); await idle(restricted);
    await waitUntil("it leads its workspace", async () => (await get(ws.id).catch(() => null))?.mainAgentId === restricted, { baseMs: 60_000 });
    await client.sendAgentMessage(restricted, "TRY-PLAN");
    const reply = (await got(restricted, "TRY-PLAN")).calls[0];
    assert.match(reply.text, expected);
    assert.equal(JSON.parse(reply.text).planId, null);
    assert.equal((await client.fetchAgents({ page: { limit: 100 } })).entries.filter(e => e.agent.workspaceId === ws.id).length, 1, "no successor");
  }
  step("a plan-mode lead and a lead with an uncopied variable were refused; no successor was made");

  // 6. No environment value in anything Follow-up wrote, or in what it told the agents.
  const walk = async dir => (await readdir(dir, { withFileTypes: true })).reduce(async (all, e) => [...await all, ...(e.isDirectory() ? await walk(join(dir, e.name)) : [join(dir, e.name)])], Promise.resolve([]));
  for (const file of await walk(data)) assert.ok(!(await readFile(file, "utf8").catch(() => "")).includes(SECRET), `${file} holds a launch environment value`);
  for (const r of await receipts()) assert.ok(!JSON.stringify(r).includes(SECRET), "an agent was told an environment value");
  step("no launch environment value in Follow-up's data or in any reply");
  console.log("PASS check-handoff");
} catch (error) {
  console.error((await readFile(join(root, "daemon.log"), "utf8").catch(() => "")).split("\n").filter(l => /follow-up|error/i.test(l)).slice(-25).join("\n"));
  console.error((await receipts()).slice(-5).map(r => JSON.stringify(r).slice(0, 1500)).join("\n"));
  throw error;
} finally {
  await client?.close().catch(() => undefined);
  if (daemon) { try { process.kill(-daemon.pid, "SIGTERM"); } catch { daemon.kill("SIGTERM"); } await sleep(2_000); }
  if (process.argv.includes("--keep")) console.log(`kept ${root}`); else await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 });
}
process.exit(0);
