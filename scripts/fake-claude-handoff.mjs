// A stand-in for the Claude CLI, for scripts/check-handoff.mjs only: it speaks the Agent SDK's stream-json protocol to an
// isolated Paseo daemon, calls Follow-up's tools over the MCP config Paseo passes, runs Follow-up's Stop hook as Claude
// Code would (with empty session_crons and background_tasks lists), and does what its synthetic prompt says. No model and no credentials.
import { spawn } from "node:child_process";
import { appendFile, readFile } from "node:fs/promises";
import { createInterface } from "node:readline";
import { randomUUID } from "node:crypto";
import { join } from "node:path";

const args = process.argv.slice(2);
if (args.includes("--version") || args.includes("-v")) { console.log("2.1.333 (Claude Code)"); process.exit(0); }
const flag = name => { const joined = args.find(a => a.startsWith(`${name}=`)); if (joined) return joined.slice(name.length + 1); const i = args.indexOf(name); return i >= 0 ? args[i + 1] : null; };
// Claude reports the permission mode it runs in with every turn; Paseo saves that as the agent's runtime mode.
let permissionMode = flag("--permission-mode") ?? "default";
// Paseo's MCP server arrives on the command line, or (newer Agent SDKs) in the initialize request.
let servers = (() => { try { return JSON.parse(flag("--mcp-config") ?? "{}").mcpServers ?? {}; } catch { return {}; } })();
const session = flag("--resume") ?? flag("--session-id") ?? randomUUID();
const model = flag("--model") ?? "haiku";
const config = process.env.CLAUDE_CONFIG_DIR;
const sleep = ms => new Promise(r => setTimeout(r, ms));
const write = value => process.stdout.write(JSON.stringify(value) + "\n");

const mcpSession = {};
let initialized = false;
async function rpc(server, body) {
  const response = await fetch(server.url, { method: "POST", headers: { ...server.headers, "content-type": "application/json", accept: "application/json, text/event-stream", ...(mcpSession.id ? { "mcp-session-id": mcpSession.id } : {}) }, body: JSON.stringify({ jsonrpc: "2.0", ...body }) });
  mcpSession.id = response.headers.get("mcp-session-id") ?? mcpSession.id;
  const text = await response.text();
  if (body.id === undefined) return null;
  const json = text.trim().startsWith("{") ? JSON.parse(text) : JSON.parse(text.split("\n").filter(l => l.startsWith("data:")).map(l => l.slice(5)).pop());
  if (json.error) throw new Error(json.error.message);
  return json.result;
}
async function call(name, input) {
  const server = Object.values(servers).find(s => s?.url);
  if (!server) return { isError: true, text: "no Paseo MCP" };
  if (!initialized) {
    await rpc(server, { id: 1, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "fake-claude", version: "1" } } });
    await rpc(server, { method: "notifications/initialized" });
    initialized = true;
  }
  const result = await rpc(server, { id: randomUUID(), method: "tools/call", params: { name, arguments: input } });
  return { isError: !!result.isError, text: result.content?.[0]?.text ?? "" };
}

async function hooks(event, extra) {
  const settings = await readFile(join(config, "settings.json"), "utf8").then(JSON.parse, () => null);
  for (const group of settings?.hooks?.[event] ?? []) for (const hook of group.hooks ?? []) {
    await new Promise(resolve => {
      const child = spawn("sh", ["-c", hook.command], { env: process.env, stdio: ["pipe", "ignore", "ignore"] });
      child.on("exit", resolve); child.on("error", resolve);
      child.stdin.end(JSON.stringify({ hook_event_name: event, session_id: session, cwd: process.cwd(), ...extra }));
    });
  }
}

let second = false;
let interrupted = false;
let wake = false;
const init = () => write({ type: "system", subtype: "init", session_id: session, uuid: randomUUID(), cwd: process.cwd(), tools: [], mcp_servers: [], model, permissionMode, apiKeySource: "none", slash_commands: [], output_style: "default", skills: [], plugins: [], claude_code_version: "2.1.333" });
async function turn(text) {
  interrupted = false;
  init();
  const calls = [];
  const use = async (name, input) => { const reply = await call(name, input).catch(error => ({ isError: true, text: String(error) })); calls.push({ name, ...reply }); return reply; };
  if (text.includes("SLOW-LONG")) {
    // A turn long enough to be stopped; a stopped one ends as Claude's does, with no Stop hook.
    for (let i = 0; i < 300 && !interrupted; i++) await sleep(100);
    if (interrupted) {
      await appendFile(join(config, "fake-receipts.jsonl"), JSON.stringify({ agentId: process.env.PASEO_AGENT_ID, text, calls, interrupted }) + "\n");
      write({ type: "result", subtype: "error_during_execution", is_error: true, session_id: session, uuid: randomUUID(), duration_ms: 10, duration_api_ms: 10, num_turns: 1, stop_reason: null, total_cost_usd: 0, usage: { input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 }, modelUsage: {}, permission_denials: [], errors: [] });
      return;
    }
  } else if (text.includes("REGISTER-PR")) {
    await use("follow_register_pr", { repo: "example/app", number: 7, stack: "synthetic" });
  } else if (text.includes("WAKE-LATER")) {
    wake = true;
  } else if (text.includes("SET-TIMER")) {
    await use("follow_update_obligation", { title: "Synthetic release probe", status: "waiting", trigger: { event: "at", inMinutes: 1 } });
  } else if (text.includes("Synthetic release probe")) {
    await use("follow_update_obligation", { title: "Synthetic release probe", status: "done", evidence: "Synthetic: it arrived." });
  } else if (text.includes("HANDOFF-NOW") || text.includes("TRY-PLAN")) {
    const input = { briefing: "Synthetic briefing: keep the fictional checklist moving.", reason: "Context is large" };
    const dry = await use("follow_hand_off_main", input);
    const planId = (() => { try { return JSON.parse(dry.text).planId; } catch { return null; } })();
    if (planId && text.includes("HANDOFF-NOW")) await use("follow_hand_off_main", { ...input, confirm: true, planId });
    if (text.includes("SLOW")) await sleep(5_000);
  } else if (text.includes("Follow-up handoff ")) {
    await use("follow_accept_handoff", {});
    await use("follow_update_obligation", { title: "Synthetic first check-in", status: "waiting", trigger: { event: "at", inMinutes: 1 } });
  } else if (text.includes("Synthetic first check-in") && !second) {
    second = true;
    await use("follow_update_obligation", { title: "Another look after the old lead is archived", status: "waiting", new: true, trigger: { event: "at", inMinutes: 2 } });
  }
  await appendFile(join(config, "fake-receipts.jsonl"), JSON.stringify({ agentId: process.env.PASEO_AGENT_ID, text, calls }) + "\n");
  const reply = "Done.";
  write({ type: "assistant", session_id: session, uuid: randomUUID(), parent_tool_use_id: null, message: { id: `msg_${randomUUID()}`, type: "message", role: "assistant", model, content: [{ type: "text", text: reply }], stop_reason: "end_turn", usage: { input_tokens: 1, output_tokens: 1 } } });
  await hooks("Stop", { stop_hook_active: true, session_crons: [], background_tasks: [] });
  write({ type: "result", subtype: "success", is_error: false, session_id: session, uuid: randomUUID(), duration_ms: 10, duration_api_ms: 10, num_turns: 1, result: reply, stop_reason: "end_turn", total_cost_usd: 0, usage: { input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 }, modelUsage: {}, permission_denials: [] });
  // A turn Claude starts by itself, as when background work wakes it: a turn with no prompt, and no end until stopped.
  if (wake) { wake = false; setTimeout(() => { init(); write({ type: "assistant", session_id: session, uuid: randomUUID(), parent_tool_use_id: null, message: { id: `msg_${randomUUID()}`, type: "message", role: "assistant", model, content: [{ type: "text", text: "Woken by itself." }], stop_reason: null, usage: { input_tokens: 1, output_tokens: 1 } } }); }, 2_000); }
}

let chain = Promise.resolve();
createInterface({ input: process.stdin }).on("line", line => {
  let message;
  try { message = JSON.parse(line); } catch { return; }
  if (message.type === "control_request") {
    const initialize = message.request?.subtype === "initialize";
    if (initialize && message.request.mcpServers) servers = { ...servers, ...message.request.mcpServers };
    if (message.request?.subtype === "mcp_set_servers") servers = { ...servers, ...message.request.servers };
    if (message.request?.subtype === "set_permission_mode") permissionMode = message.request.mode;
    if (message.request?.subtype === "interrupt") interrupted = true;
    const response = initialize ? { commands: [], agents: [], output_style: "default", available_output_styles: ["default"], models: [{ value: "haiku", displayName: "Haiku", description: "Synthetic" }], account: {}, claude_code_version: "2.1.333", mcp_servers_applied: true } : {};
    write({ type: "control_response", response: { subtype: "success", request_id: message.request_id, response } });
  } else if (message.type === "user") {
    const content = message.message?.content;
    const text = typeof content === "string" ? content : (content ?? []).filter(c => c.type === "text").map(c => c.text).join("\n");
    chain = chain.then(() => turn(text)).catch(error => process.stderr.write(`fake claude: ${error}\n`));
  }
}).on("close", () => process.exit(0));
