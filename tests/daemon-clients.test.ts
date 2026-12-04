// daemon-clients-reach-every-listener: every Follow-up daemon client (the worker, the standalone bridge, the update
// watchdog) reaches Paseo however its daemon listens (host:port, IPv6, a socket path, a listener list), and a failed
// connection says why. Each case starts a real WebSocket server on the listener and a real DaemonClient against it;
// the client's hello reaching the server's /ws is the proof.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, readdir, symlink, writeFile } from "node:fs/promises";
import { rm } from "./support/store-temp-dir";
import { createServer, type Server } from "node:http";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createRequire } from "node:module";
import { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { daemonFailure, daemonSocketFactory, daemonSocketPath, daemonUrl } from "../server/daemon-url.mjs";
import { mcpSource } from "../server/mcp-source";
import { sharedDaemon, type Daemon } from "../server/daemon";

const run = promisify(execFile);
// `ws` as production finds it: beside Paseo's client, not a dependency of Follow-up's own.
const ws = createRequire(resolve("node_modules/@getpaseo/client/package.json"))("ws") as { WebSocket: new (...args: any[]) => unknown; WebSocketServer: new (o: { server: Server }) => any };
const { WebSocketServer, WebSocket: WsWebSocket } = ws;
// A socket path must stay under ~104 bytes, so the fixtures live in a short directory of their own (not tempDir's
// tmpdir), removed through the helper's rm (invariant 39).
const scratch = () => mkdtemp("/tmp/fu-sock-");
const REACH_MS = 10_000;

type Listener = { listen: (port: number, dir: string) => string; bind: (server: Server, port: number, dir: string) => Promise<void> };
const tcp = (host: string): Listener["bind"] => (server, port) => new Promise((ok, fail) => { server.once("error", fail); server.listen(port, host, () => ok()); });
const unix: Listener["bind"] = (server, _port, dir) => new Promise((ok, fail) => { server.once("error", fail); server.listen(join(dir, "acme,daemon.sock"), () => ok()); });
const LISTENERS: Record<string, Listener> = {
  "host:port": { listen: port => `127.0.0.1:${port}`, bind: tcp("127.0.0.1") },
  "port only": { listen: port => String(port), bind: tcp("127.0.0.1") },
  "IPv6": { listen: port => `[::1]:${port}`, bind: tcp("::1") },
  "a listener list": { listen: port => ` 127.0.0.1:${port} , 100.64.0.1:${port}`, bind: tcp("127.0.0.1") },
  "a socket path": { listen: (_port, dir) => join(dir, "acme,daemon.sock"), bind: unix },
  "a unix:// socket": { listen: (_port, dir) => `unix://${join(dir, "acme,daemon.sock")}`, bind: unix },
};

/** A stand-in daemon on the listener: resolves with the path and first message of the first client that reaches it. */
async function daemonOn(listener: Listener, dir: string) {
  const server = createServer();
  const wss = new WebSocketServer({ server });
  const port = 20000 + Math.floor(Math.random() * 20000);
  await listener.bind(server, port, dir);
  // Bounded: a client that never arrives fails the test instead of hanging it.
  let timer: NodeJS.Timeout | undefined;
  const reached = new Promise<{ path: string; first: string }>((ok, fail) => {
    timer = setTimeout(() => fail(new Error(`no client reached the daemon on ${listener.listen(port, dir)} within ${REACH_MS} ms`)), REACH_MS);
    wss.on("connection", (socket: any, request: { url?: string }) => socket.once("message", (data: unknown) => { clearTimeout(timer); ok({ path: request.url ?? "", first: String(data) }); }));
  });
  void reached.catch(() => undefined);
  const close = async () => { clearTimeout(timer); for (const c of wss.clients) c.terminate(); await new Promise(ok => wss.close(() => ok(null))); await new Promise(ok => server.close(() => ok(null))); };
  return { listen: listener.listen(port, dir), reached, close };
}
const ipv6 = await new Promise<boolean>(ok => { const s = createServer(); s.once("error", () => ok(false)); s.listen(0, "::1", () => s.close(() => ok(true))); });

test("daemon-clients: Node's built-in WebSocket can't open a socket address, so no client may rely on it", () => {
  assert.throws(() => new WebSocket("ws+unix:///tmp/acme.sock:/ws"), /ws: or wss:/);
});

test("daemon-clients: socket paths come out of the address as Paseo's CLI reads them", () => {
  assert.equal(daemonSocketPath("ws://127.0.0.1:6767/ws"), null);
  assert.equal(daemonSocketPath("ws+unix:///tmp/acme,daemon.sock:/ws"), "/tmp/acme,daemon.sock");
  assert.equal(daemonSocketPath("ws+unix://~/acme.sock:/ws", "/home/user"), "/home/user/acme.sock");
  assert.equal(daemonSocketPath(String.raw`ws+unix://\\.\pipe\acme,daemon:/ws`), String.raw`\\.\pipe\acme,daemon`);
});

for (const [form, listener] of Object.entries(LISTENERS)) {
  test(`daemon-clients: the worker's client reaches a daemon listening on ${form}`, { skip: form === "IPv6" && !ipv6 ? "no IPv6 loopback here" : false }, async () => {
    const dir = await scratch();
    const daemon = await daemonOn(listener, dir);
    try {
      await writeFile(join(dir, "config.json"), JSON.stringify({ daemon: { listen: daemon.listen } }));
      const env: NodeJS.ProcessEnv = { ...process.env, PASEO_HOME: dir };
      delete env.PASEO_DAEMON_URL;
      // The worker's own options (server/daemon.ts), `ws` resolved beside the client as on a Paseo install.
      const script = `import { workerClientOptions, socketModule } from ${JSON.stringify(resolve("server/daemon.ts"))};
        import { DaemonClient } from "@getpaseo/client/internal/daemon-client";
        const entry = ${JSON.stringify(resolve("node_modules/@getpaseo/client/dist/daemon-client.js"))};
        const client = new DaemonClient({ ...await workerClientOptions(socketModule(entry)), connectTimeoutMs: 1000 });
        await client.connect().catch(() => undefined); await client.close().catch(() => undefined);`;
      const child = run(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script], { env, cwd: resolve(".") });
      const reached = await daemon.reached;
      await child.catch(() => undefined);
      assert.equal(reached.path, "/ws");
      assert.match(reached.first, /hello/i);
    } finally { await daemon.close(); await rm(dir, { recursive: true, force: true }); }
  });

  test(`daemon-clients: the standalone bridge reaches a daemon listening on ${form}`, { skip: form === "IPv6" && !ipv6 ? "no IPv6 loopback here" : false }, async () => {
    const dir = await scratch();
    const daemon = await daemonOn(listener, dir);
    try {
      await writeFile(join(dir, "config.json"), JSON.stringify({ daemon: { listen: daemon.listen } }));
      // A Paseo install's layout: the client with `ws` beside it.
      const install = join(dir, "install");
      await mkdir(join(install, "node_modules", "@getpaseo"), { recursive: true });
      await symlink(resolve("node_modules/@getpaseo/client"), join(install, "node_modules", "@getpaseo", "client"));
      await symlink(resolve("node_modules/ws"), join(install, "node_modules", "ws"));
      const entry = join(install, "node_modules", "@getpaseo", "client", "dist", "daemon-client.js");
      await writeFile(join(dir, "bridge.mjs"), mcpSource);
      const env: NodeJS.ProcessEnv = { ...process.env, PASEO_HOME: dir, PASEO_AGENT_ID: "fixture-agent", FOLLOW_UP_CLIENT_ENTRY: entry };
      delete env.PASEO_DAEMON_URL;
      const child = run(process.execPath, [join(dir, "bridge.mjs"), "call", "workspace_status", "{}"], { env, timeout: 15_000 });
      const reached = await daemon.reached;
      await daemon.close();
      await child.catch(() => undefined);
      assert.equal(reached.path, "/ws");
      assert.match(reached.first, /hello/i);
    } finally { await daemon.close().catch(() => undefined); await rm(dir, { recursive: true, force: true }); }
  });
}

test("daemon-clients: the shared factory takes the real DaemonClient to a socket with a ~ path", async () => {
  const dir = await mkdtemp(join(homedir(), ".fu-sock-"));
  const listener: Listener = { listen: (_port, d) => "~/" + d.slice(homedir().length + 1) + "/acme.sock", bind: (server, _port, d) => new Promise(ok => server.listen(join(d, "acme.sock"), () => ok())) };
  const daemon = await daemonOn(listener, dir);
  try {
    const client = new DaemonClient({ url: daemonUrl({ daemon: { listen: daemon.listen } }), clientId: "acme", clientType: "cli", reconnect: { enabled: false }, connectTimeoutMs: 2000, webSocketFactory: daemonSocketFactory(WsWebSocket, homedir()) } as any);
    void client.connect().catch(() => undefined);
    assert.equal((await daemon.reached).path, "/ws");
    await client.close().catch(() => undefined);
  } finally { await daemon.close(); await rm(dir, { recursive: true, force: true }); }
});

test("daemon-clients: a failed connection logs its real cause once, then again only when it changes or after a reconnect", async () => {
  const lines: string[] = [];
  let next: () => Promise<Daemon> = async () => { throw new Error(daemonFailure("ws+unix:///tmp/acme.sock:/ws", new Error("connect ENOENT /tmp/acme.sock"))); };
  const connect = sharedDaemon(() => next(), { log: line => lines.push(line) });
  const attempt = () => connect(async () => true).catch(() => false);
  await attempt(); await attempt(); await attempt();
  assert.deepEqual(lines, ["[follow-up] can't connect to Paseo at /tmp/acme.sock: connect ENOENT /tmp/acme.sock"]);
  next = async () => { throw new Error("connect ECONNREFUSED"); };
  await attempt(); await attempt();
  assert.equal(lines.length, 2);
  const live = { close: async () => undefined, connectionState: { status: "connected" } } as unknown as Daemon;
  next = async () => live;
  assert.equal(await attempt(), true);
  await connect(async () => { (live as any).connectionState.status = "disconnected"; throw new Error("dropped"); }).catch(() => undefined);
  next = async () => { throw new Error("connect ECONNREFUSED"); };
  await attempt();
  assert.equal(lines.length, 3, "after a connection opened, the same cause is news again");
});

test("daemon-clients: the logged address carries no credentials", () => {
  assert.equal(daemonFailure("wss://acme:secret@example.com/ws?token=abc", new Error("boom")), "can't connect to Paseo at wss://example.com/ws: boom");
});

test("daemon-clients: every DaemonClient Follow-up builds gets the shared WebSocket factory", async () => {
  const builders: Record<string, RegExp> = {
    "server/daemon.ts": /new module\.DaemonClient\(options\)/,
    "server/mcp.mjs": /new DaemonClient\(\{[^\n]*webSocketFactory: daemonSocketFactory\(/,
    "server/update-watchdog.mjs": /new DaemonClient\(\{ \.\.\.job\.daemon, \.\.\.socketOptions\(job\.clientEntry\)/,
  };
  for (const dir of ["server", "shared"]) {
    for (const file of await readdir(dir)) {
      if (!/\.(?:ts|mjs)$/.test(file) || file.endsWith("-source.ts")) continue;
      const path = `${dir}/${file}`, text = await readFile(path, "utf8");
      const built = (text.match(/new (?:module\.)?DaemonClient\(/g) ?? []).length;
      if (!built) continue;
      assert.ok(builders[path], `${path} builds a DaemonClient outside the known builders`);
      assert.match(text, builders[path], `${path} builds a DaemonClient without the shared WebSocket factory`);
    }
  }
  const worker = await readFile("server/daemon.ts", "utf8");
  assert.match(worker, /const options = await workerClientOptions\(\);\n\s*const client = traceDaemon\(new module\.DaemonClient\(options\)\)/);
  const watchdog = await readFile("server/update-watchdog.mjs", "utf8");
  assert.equal((watchdog.match(/new DaemonClient\(\{ \.\.\.job\.daemon, \.\.\.socketOptions\(job\.clientEntry\)/g) ?? []).length, 2);
});

test("daemon-clients: diagnostics say why the versions are unknown when Paseo can't be reached", async () => {
  const { versionsSection } = await import("../server/report-issue-adapter");
  const down = async () => { throw new Error(daemonFailure("ws+unix:///tmp/acme.sock:/ws", new Error("connect ENOENT /tmp/acme.sock"))); };
  const section = await versionsSection({ updates: down, serverInfo: down } as never);
  const why = "unknown (can't connect to Paseo at /tmp/acme.sock: connect ENOENT /tmp/acme.sock)";
  assert.deepEqual(section.rows, [["Follow-up", why], ["Paseo", `daemon ${why}`]]);
  const up = await versionsSection({ updates: async () => ({ version: "9.9.9", channel: "beta", installKind: "npm", mode: "notify", history: [] }), serverInfo: async () => ({ version: "0.18.1" }) } as never);
  assert.deepEqual(up.rows, [["Follow-up", "9.9.9 (beta channel, installed from npm, updates: notify)"], ["Paseo", "daemon 0.18.1"]]);
});
