import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { execFileSync } from "node:child_process";
import { mcpSource } from "../server/mcp-source";

for (const caller of ["worker", "generated bridge"]) {
  test(`daemon-url: ${caller} connects to the first TCP listener`, async () => {
    const home = await mkdtemp(join(tmpdir(), "follow-url-"));
    try {
      await writeFile(join(home, "config.json"), JSON.stringify({ daemon: { listen: "127.0.0.1:6767,100.64.0.1:6767" } }));
      const env: NodeJS.ProcessEnv = { ...process.env, PASEO_HOME: home, PASEO_AGENT_ID: "fixture-agent" };
      delete env.PASEO_DAEMON_URL;
      let result: string;
      if (caller === "worker") {
        result = execFileSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", `import { daemonOptions } from ${JSON.stringify(resolve("server/daemon.ts"))}; console.log(JSON.stringify(await daemonOptions()));`], { env, encoding: "utf8" });
      } else {
        const client = join(home, "client.mjs");
        await writeFile(client, `export class DaemonClient { constructor(options) { this.options = options; new URL(options.url); } async connect() {} async close() {} async invokePluginRpc() { return { url: this.options.url }; } }`);
        const bridge = join(home, "bridge.mjs");
        await writeFile(bridge, mcpSource);
        result = execFileSync(process.execPath, [bridge, "call", "workspace_status", "{}"], { env: { ...env, FOLLOW_UP_CLIENT_ENTRY: client }, encoding: "utf8" });
      }
      const url = JSON.parse(result).url;
      assert.equal(new URL(url).href, "ws://127.0.0.1:6767/ws");
    } finally { await rm(home, { recursive: true, force: true }); }
  });
}

import { daemonUrl } from "../server/daemon-url.mjs";
import { readFile, readdir } from "node:fs/promises";
import { rm } from "./support/store-temp-dir";

test("daemon-url: TCP defaults, whitespace, IPv6, ports and URL override", () => {
  assert.equal(daemonUrl({}), "ws://127.0.0.1:6767/ws");
  for (const listen of ["192.0.2.1:6767", " 192.0.2.1:6767 , 100.64.0.1:6767"]) {
    assert.equal(daemonUrl({ daemon: { listen } }), "ws://192.0.2.1:6767/ws");
  }
  assert.equal(daemonUrl({ daemon: { listen: " [::1]:6767 , 100.64.0.1:6767" } }), "ws://[::1]:6767/ws");
  assert.equal(daemonUrl({ daemon: { listen: "6767" } }), "ws://127.0.0.1:6767/ws");
  assert.equal(daemonUrl({ daemon: { listen: "ignored" } }, "wss://example.com/ws"), "wss://example.com/ws");
});

test("daemon-url: socket and pipe paths keep literal commas", () => {
  for (const path of ["/tmp/acme,daemon.sock", "~/acme,daemon.sock", String.raw`\\.\pipe\acme,daemon`]) {
    assert.equal(daemonUrl({ daemon: { listen: path } }), `ws+unix://${path}:/ws`);
  }
  assert.equal(daemonUrl({ daemon: { listen: "unix:///tmp/acme,daemon.sock" } }), "ws+unix:///tmp/acme,daemon.sock:/ws");
  assert.equal(daemonUrl({ daemon: { listen: String.raw`pipe://\\.\pipe\acme,daemon` } }), String.raw`ws+unix://\\.\pipe\acme,daemon:/ws`);
});

test("daemon-url: only the shared resolver reads daemon.listen", async () => {
  for (const dir of ["server", "shared"]) {
    for (const file of await readdir(dir)) {
      if (!/\.(?:ts|mjs)$/.test(file) || file.endsWith("-source.ts") || file === "daemon-url.mjs") continue;
      assert.doesNotMatch(await readFile(`${dir}/${file}`, "utf8"), /daemon\s*\??\.\s*listen|daemon\s*\[\s*["']listen["']\s*\]/, `${dir}/${file} bypasses daemonUrl`);
    }
  }
  const worker = await readFile("server/daemon.ts", "utf8");
  const bridge = await readFile("server/mcp.mjs", "utf8");
  for (const source of [worker, bridge]) assert.match(source, /daemonUrl\(config/);
});

test("vendored-kit-matches-its-tag: CI checks server/daemon-endpoint/ against the kit tag its headers name", async () => {
  const files = (await readdir("server/daemon-endpoint")).filter(f => /\.(?:mjs|mts|ts)$/.test(f)).sort();
  assert.deepEqual(files, ["index.d.mts", "index.mjs"]);
  const versions = new Set<string>();
  for (const file of files) {
    const first = (await readFile(`server/daemon-endpoint/${file}`, "utf8")).split("\n", 1)[0];
    const m = /^\/\/ Vendored from paseo-plugin-kit v(\S+) \(daemon-endpoint\//.exec(first);
    assert.ok(m, `server/daemon-endpoint/${file} starts with the kit's vendored header`);
    versions.add(m[1]);
  }
  assert.equal(versions.size, 1, "every vendored file comes from one kit version");
  const ci = await readFile(".github/workflows/ci.yml", "utf8");
  assert.match(ci, new RegExp(`repository: tomgrin10/paseo-plugin-kit\\n\\s+ref: v${[...versions][0].replace(/\./g, "\\.")}\\n`));
  assert.match(ci, /run: node \.paseo-plugin-kit\/bin\/paseo-kit\.mjs vendor --check daemon-endpoint server\/daemon-endpoint$/m);
});
