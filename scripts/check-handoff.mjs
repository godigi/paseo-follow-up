// Hand off main on a real Paseo daemon (docs/hand-off-main.md). Starts an isolated daemon (never the user's) whose
// Claude provider runs scripts/fake-claude-handoff.mjs (a stand-in: no model runs, so what a model would do isn't
// checked), installs the packed plugin and drives synthetic agents:
//   1. a message queued behind the lead's turn stops the handoff (nothing moves);
//   2. a second try picks the same successor up and moves the role once the lead stays idle;
//   3. a new workspace message (a task's time trigger) reaches the successor with no card and no click;
//   4. the old lead is archived by hand: the successor stays and gets a second message, and can ask for its own handoff
//      without being reopened;
//   5. a lead in plan mode, and one with an environment variable a handoff doesn't copy, get no successor;
//   6. a message Paseo holds after a Stop refuses the handoff until a message of Follow-up's own reaches the lead (and
//      carries the held one along); then the same lead hands off;
//   7. another plugin's create hook that quotes the launch environment in its error: nothing Follow-up says, saves or
//      logs repeats it;
//   8. no launch environment value is anywhere in Follow-up's data; the files of Paseo's that hold one are listed.
//
//   node scripts/check-handoff.mjs [--keep] [--part handoff|held]   (handoff: 1-5 and 8; held: 6-8; default both)
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, mkdir, readFile, readdir, writeFile, rm, copyFile, stat } from "node:fs/promises";
import { join, dirname, relative } from "node:path";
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
const part = process.argv.includes("--part") ? process.argv[process.argv.indexOf("--part") + 1] : "all";
assert.ok(["all", "handoff", "held"].includes(part), "--part is handoff or held");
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

  const walk = async dir => (await readdir(dir, { withFileTypes: true })).reduce(async (all, e) => [...await all, ...(e.isDirectory() ? await walk(join(dir, e.name)) : e.isFile() ? [join(dir, e.name)] : [])], Promise.resolve([]));
  const record = async id => { for (const dir of await readdir(join(home, "agents"))) { const text = await readFile(join(home, "agents", dir, `${id}.json`), "utf8").catch(() => null); if (text) return JSON.parse(text); } throw new Error(`no record for ${id}`); };
  const w = await workspace("Synthetic handoff workspace", "quiet");
  const plain = await workspace("Synthetic plan-mode workspace", "plan");
  const fenced = await workspace("Synthetic fenced workspace", "fenced");
  const stoppedAt = await workspace("Synthetic stopped workspace", "stopped");
  const echo = await workspace("Synthetic echo workspace", "echo");
  const auto = await workspace("Synthetic woken workspace", "woken");
  await writeFile(join(data, "handoff.json"), JSON.stringify({ enable_main_handoff: true, workspaces: [w.id, plain.id, fenced.id, stoppedAt.id, echo.id, auto.id], profiles: ["claude:auto", "claude:bypassPermissions"], env_keys: ["SYNTHETIC_COPIED", "SYNTHETIC_ECHO"] }));
  const tracked = (ws, id) => waitUntil("it leads its workspace", async () => (await get(ws.id).catch(() => null))?.mainAgentId === id, { baseMs: 60_000 });
  const agentsIn = async ws => (await client.fetchAgents({ page: { limit: 100 } })).entries.filter(e => e.agent.workspaceId === ws.id).length;
  const start = async (ws, options) => { const id = (await ws.agents.create(options)).id; await got(id, "Synthetic hello"); await idle(id); await tracked(ws, id); return id; };
  const planOf = async (id, text) => { await client.sendAgentMessage(id, text); return (await got(id, text)).calls[0]; };
  /** The role moves and is accepted, after `lead` is told to hand off. */
  const handsOff = async (ws, lead) => {
    const asked = Date.now();
    await client.sendAgentMessage(lead, "HANDOFF-NOW");
    const moved = await waitUntil("the role moves and is accepted", async () => { const x = await get(ws.id); if (x.handoff?.state === "stopped" && Date.now() - asked > 15_000) throw new Error(`stopped: ${x.handoff.note}\n${JSON.stringify((await receipts()).at(-1), null, 1)}`); return x.handoff?.state === "accepted" && x; }, { baseMs: 150_000, everyMs: 1_000 });
    assert.ok(Date.now() - asked >= 30_000, "only after the quiet window");
    return moved;
  };

  if (part !== "held") {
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

  }

  if (part !== "handoff") {
  // A synthetic plugin beside Follow-up: it records how Paseo reports each turn's end, and (once armed) refuses a
  // create with an error that quotes the launch environment.
  const echoing = join(root, "echo-plugin");
  await mkdir(echoing);
  await writeFile(join(echoing, "paseo-plugin.json"), JSON.stringify({ id: "handoff-echo-fixture", requirements: { paseo: ">=0.15.0" } }));
  await writeFile(join(echoing, "index.server.ts"), [
    'import { appendFileSync, existsSync } from "node:fs";',
    'import { join } from "node:path";',
    'export default function contribute(server: any) {',
    '  server.on("agent.turn_ended", (event: any) => appendFileSync(join(process.env.PASEO_HOME!, "turns.jsonl"), JSON.stringify({ agentId: event.agent.id, outcome: event.outcome.kind }) + "\\n"));',
    '  server.before("agent.create", ({ request }: any) => {',
    '    if (request.env?.SYNTHETIC_ECHO && existsSync(join(process.env.PASEO_HOME!, "echo-armed"))) throw new Error(`synthetic create hook refused ${JSON.stringify(request.env)}`);',
    '    return request;',
    '  });',
    '  return () => {};',
    '}',
  ].join("\n"));
  await cli("plugin", "install", echoing);
  await waitUntil("Follow-up is still up", async () => JSON.parse(await readFile(join(data, "hooks-enabled.json"), "utf8").catch(() => "{}")).expiresAt > Date.now(), { baseMs: 60_000 });
  const ends = async id => (await readFile(join(home, "turns.jsonl"), "utf8").catch(() => "")).split("\n").filter(Boolean).map(l => JSON.parse(l)).filter(e => e.agentId === id).map(e => e.outcome);

  // 6a. A turn Claude started by itself, stopped: Paseo reports it completed, yet holds what was queued behind it.
  const woken = await start(auto, { config: { provider: "claude/haiku", modeId: "auto" }, env: { SYNTHETIC_COPIED: SECRET }, title: "Synthetic woken lead", prompt: "Synthetic hello" });
  const unprompted = await planOf(woken, "/before TRY-PLAN");
  assert.deepEqual(JSON.parse(unprompted.text).blockers, [], unprompted.text);
  await idle(woken);
  await client.sendAgentMessage(woken, "/wake WAKE-LATER");
  await got(woken, "/wake WAKE-LATER"); await idle(woken);
  await waitUntil("Claude starts a turn by itself", async () => (await agent(woken)).status === "running", { baseMs: 30_000 });
  const before = (await ends(woken)).length;
  await client.sendAgentMessage(woken, "Queued behind the woken turn", { activeTurnBehavior: "queue" });
  await client.cancelAgent(woken);
  await idle(woken); await sleep(15_000);
  assert.equal((await receipts()).filter(r => r.agentId === woken && r.text.includes("Queued behind the woken turn")).length, 0, "Paseo holds it after the Stop");
  const reported = (await ends(woken)).slice(before);
  const asked = await planOf(woken, "/after TRY-PLAN");
  assert.match(asked.text, /can't rule out messages Paseo still holds/);
  step(`a stopped turn Claude started itself was reported to plugins as ${reported.join(", ") || "nothing"}; the message is held and the lead is refused`);

  // 6. A Stop: Paseo keeps what was queued behind the turn, and nothing can list it.
  const lead = await start(stoppedAt, { config: { provider: "claude/haiku", modeId: "auto" }, env: { SYNTHETIC_COPIED: SECRET }, title: "Synthetic stopped lead", prompt: "Synthetic hello" });
  // A helper's unfinished PR keeps this workspace from being all done: Follow-up would otherwise queue its Done check
  // once the lead's last task closes, and a handoff counts that unsent check as a message still in flight.
  const helper = (await stoppedAt.agents.create({ config: { provider: "claude/haiku", modeId: "auto" }, title: "Synthetic helper", prompt: "Synthetic hello" })).id;
  await got(helper, "Synthetic hello"); await idle(helper);
  const registered = await planOf(helper, "REGISTER-PR");
  assert.equal(registered.isError, false, registered.text);
  await client.sendAgentMessage(lead, "SLOW-LONG");
  await waitUntil("the lead is working", async () => (await agent(lead)).status === "running", { baseMs: 30_000 });
  await client.sendAgentMessage(lead, "Queued before the stop", { activeTurnBehavior: "queue" });
  await client.cancelAgent(lead);
  await idle(lead); await sleep(15_000);
  const held = async () => (await receipts()).filter(r => r.agentId === lead && r.text.includes("Queued before the stop"));
  assert.equal((await held()).length, 0, "Paseo holds it after the Stop");
  // A slash command takes nothing along, so the lead can ask while the message is still held.
  const refused = await planOf(lead, "/first TRY-PLAN");
  assert.match(refused.text, /can't rule out messages Paseo still holds/);
  assert.equal(JSON.parse(refused.text).planId, null);
  assert.equal((await held()).length, 0, "still held");
  step("after a Stop, with a message held, the lead is refused");
  // The way out needs nobody: a task due in a minute; Follow-up's message carries the held one along.
  await client.sendAgentMessage(lead, "/second SET-TIMER");
  const set = (await got(lead, "/second SET-TIMER")).calls[0];
  assert.equal(set.isError, false, set.text);
  const released = await got(lead, "Synthetic release probe");
  assert.equal(released.calls[0].isError, false, released.calls[0].text);
  await waitUntil("the held message arrived", async () => (await held()).length > 0, { baseMs: 30_000 });
  await idle(lead);
  const clear = await planOf(lead, "/third TRY-PLAN");
  assert.deepEqual(JSON.parse(clear.text).blockers, [], clear.text);
  step("Follow-up's own message carried the held one along, and the same lead can hand off");
  const moved = await handsOff(stoppedAt, lead);
  assert.equal(await agentsIn(stoppedAt), 3, "the lead, the helper and one successor");
  step(`it handed off: ${moved.mainAgentId === lead ? "no" : "the successor"} leads and accepted`);

  // 7. Another plugin's create hook quotes the environment in its error.
  const environment = { SYNTHETIC_COPIED: SECRET, SYNTHETIC_ECHO: "1" };
  const quoted = await start(echo, { config: { provider: "claude/haiku", modeId: "auto" }, env: environment, title: "Synthetic echo lead", prompt: "Synthetic hello" });
  await writeFile(join(home, "echo-armed"), "");
  const direct = await echo.agents.create({ config: { provider: "claude/haiku", modeId: "auto" }, env: environment, title: "Synthetic direct create" }).then(() => null, error => String(error?.message ?? error));
  assert.ok(direct?.includes(SECRET), `Paseo passes the hook's words to its caller: ${direct}`);
  await client.sendAgentMessage(quoted, "HANDOFF-NOW");
  const reply = await got(quoted, "HANDOFF-NOW");
  const confirm = reply.calls.at(-1);
  assert.equal(confirm.isError, true, confirm.text);
  assert.match(confirm.text, /didn't create the successor/);
  assert.ok(!JSON.stringify(reply.calls).includes(SECRET), "the lead was told an environment value");
  const after = await get(echo.id);
  assert.equal(after.handoff.state, "stopped");
  assert.ok(!JSON.stringify(after).includes(SECRET), "the workspace record repeats it");
  assert.equal(after.mainAgentId, quoted);
  step("a create error quoting the environment: refused, and repeated nowhere by Follow-up");
  }

  // 8. No environment value in anything Follow-up wrote, logged or told the agents; Paseo's own copies, listed.
  for (const file of await walk(data)) assert.ok(!(await readFile(file, "utf8").catch(() => "")).includes(SECRET), `${file} holds a launch environment value`);
  for (const r of await receipts()) assert.ok(!JSON.stringify(r).includes(SECRET), "an agent was told an environment value");
  const logged = (await readFile(join(root, "daemon.log"), "utf8").catch(() => "")).split("\n");
  assert.equal(logged.filter(l => l.includes(SECRET) && /\[follow-up\]/.test(l)).length, 0, "Follow-up logged an environment value");
  step("no launch environment value in Follow-up's data, its log lines or any reply");
  const copies = [];
  for (const file of await walk(home)) if ((await readFile(file, "utf8").catch(() => "")).includes(SECRET)) copies.push(`${relative(home, file).replace(/[0-9a-f-]{36}/g, "<id>").replace(/[0-9a-f]{64}/g, "<key>").replace(/^agents\/[^/]+\//, "agents/<folder>/")} (mode ${((await stat(file)).mode & 0o777).toString(8)})`);
  assert.ok(copies.every(c => !c.startsWith("plugin-data/follow-up/")), "none of Follow-up's files");
  step(`Paseo's own files holding the value: ${[...new Set(copies)].sort().join("; ")}`);
  step(`daemon log lines holding it (not Follow-up's): ${logged.filter(l => l.includes(SECRET)).length}`);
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
