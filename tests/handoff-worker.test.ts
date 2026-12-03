import test from "node:test";
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fakeServer, hangingHost, type Registered } from "./support/hanging-host";
import { seed } from "./support/seed";
import { FIXTURE } from "./support/sample-input";
import { HANDOFF_FILE } from "../shared/handoff";

/**
 * Hand off main's tools on the real worker (contribute() from index.server.ts): attached only where the developer's
 * file allows, native only, and with the caller Paseo supplies. follow.agent-act trusts the agent id in its payload, so
 * neither tool is reachable through it, the shared handler map, the stdio bridge or run_action.
 */
type Before = (input: { request: Record<string, unknown> }, context: { paseo: unknown }) => Promise<Record<string, unknown> | void>;
type Tool = { name: string; execute(input: unknown, context: unknown): Promise<{ text?: string; isError?: boolean }> };

test("handoff tools are attached only where allowed, never reachable with a spoofed agent id", { timeout: 120_000 }, async t => {
  const host = await hangingHost();
  t.after(() => host.close());
  // Server modules only after the test host: server/daemon.ts reads PASEO_HOME when it is first imported.
  const { AGENT_TOOLS } = await import("../server/agent-actions");
  const { actionTools, lookupTools, overseerTools, tools } = await import("../server/mcp.mjs");
  const { HANDOFF_TOOL_NAMES } = await import("../server/handoff-tools");
  // No list a caller-supplied id can reach holds them.
  const listed = [...tools, ...actionTools, ...overseerTools, ...lookupTools].map(tool => tool[0]);
  for (const name of HANDOFF_TOOL_NAMES) {
    assert.ok(!(AGENT_TOOLS as readonly string[]).includes(name), `${name} in AGENT_TOOLS`);
    assert.ok(!listed.includes(name), `${name} in the bridge's tools`);
  }
  await seed(host.directory);
  const { default: contribute } = await import("../index.server");
  const { server, handlers } = fakeServer();
  const befores = new Map<string, Before>();
  (server as { before: unknown }).before = (name: string, handler: Before) => { befores.set(name, handler); return () => undefined; };
  const stop = contribute(server as never) as unknown as () => Promise<void>;
  t.after(() => stop());
  const agent = (id: string) => ({ id, workspaceId: FIXTURE.workspaceId, labels: {}, parentAgentId: null, provider: "claude", status: "idle" });
  const paseo = { agents: { ref: (id: string) => ({ refresh: async () => ({ agent: agent(id) }) }) } };
  const open = async (provider = "claude", agentId: string = FIXTURE.agentId) => {
    const session = await befores.get("agent.session_open")!({ request: { agentId, provider, cwd: "/fixture", workspaceId: FIXTURE.workspaceId, reason: "resume", purpose: "interactive", env: { SYNTHETIC_ROUTE: "x" }, title: null, labels: {}, tools: [], mcpServers: {} } }, { paseo }) as { tools: Tool[] };
    return session.tools;
  };
  const named = (list: Tool[]) => list.map(tool => tool.name).filter(n => HANDOFF_TOOL_NAMES.some(h => n === `follow_${h}`));
  await (handlers.get("follow.get") as Registered).input.parseAsync({ workspaceId: FIXTURE.workspaceId });
  assert.deepEqual(named(await open()), [], "off by default");
  await writeFile(join(host.directory, HANDOFF_FILE), JSON.stringify({ enable_main_handoff: true, workspaces: [FIXTURE.workspaceId], profiles: ["claude:auto"] }));
  assert.deepEqual(named(await open("codex")), [], "Claude only");
  const attached = await open();
  assert.deepEqual(named(attached), HANDOFF_TOOL_NAMES.map(n => `follow_${n}`));
  // A successor opens before it leads, as a new root agent of the workspace: it gets both, with no reopening later.
  assert.deepEqual(named(await open("claude", "new-successor")), HANDOFF_TOOL_NAMES.map(n => `follow_${n}`));

  // follow.agent-act, which takes the agent id from its payload, has neither; no RPC of its own exists.
  const act = handlers.get("follow.agent-act") as Registered;
  for (const tool of HANDOFF_TOOL_NAMES) await assert.rejects(async () => act.run(await act.input.parseAsync({ agentId: FIXTURE.agentId, tool, args: {} }), { paseo }), /Unknown Follow-up tool/);
  assert.deepEqual([...handlers.keys()].filter(k => /hand.?off|accept/i.test(k)), []);
  const run = handlers.get("follow.agent-act") as Registered;
  await assert.rejects(async () => run.run(await run.input.parseAsync({ agentId: FIXTURE.agentId, tool: "run_action", args: { action: "hand_off_main" } }), { paseo }));

  // The native tool takes the caller from the context; an id in its input is refused.
  const handOff = attached.find(tool => tool.name === "follow_hand_off_main")!;
  const context = (id: string) => ({ agent: agent(id), paseo, signal: new AbortController().signal });
  for (const name of HANDOFF_TOOL_NAMES) {
    const spoofed = await attached.find(tool => tool.name === `follow_${name}`)!.execute({ ...(name === "hand_off_main" ? { briefing: "b", reason: "r" } : {}), agentId: FIXTURE.agentId }, context("somebody-else")).catch(error => ({ isError: true, text: String(error) }));
    assert.equal(spoofed.isError, true, name);
    assert.match(spoofed.text!, /agentId/, name);
  }
  const other = await handOff.execute({ briefing: "b", reason: "r" }, context("somebody-else"));
  assert.match(other.text!, /recorded main agent/);
  const accept = await attached.find(tool => tool.name === "follow_accept_handoff")!.execute({}, context("somebody-else"));
  assert.match(accept.text!, /No handoff names you/);
});
