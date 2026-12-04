// Follow-up's installer and watchdog (1.4.0-beta.24). Written to plugin-data/follow-up/update-watchdog.mjs and run
// detached, because installing reloads Follow-up: the worker that asked for the update stops while this keeps going.
//
// It asks Paseo for the reviewed version (the integrity Follow-up checked must match), applies it, then watches the
// new version for ten minutes: Paseo's plugin list (status and error) and the new worker's heartbeat.json. If the new
// version fails to load, reports an error, or never reports in, it installs the old version again the same way.
// Every step goes to updates.jsonl, which Settings → General reads. Plain JavaScript with no dependencies besides
// Paseo's own daemon client (its path comes from the worker), so it runs whichever Follow-up version is installed.
import { appendFile, cp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { homedir } from "node:os";
import { daemonSocketFactory, socketBesideClient } from "./daemon-url.mjs";

/** How long after an update a new version must run cleanly before it counts as good (shared/update-policy.ts too). */
export const PROBATION_MS = 10 * 60_000;
/** How long the new version has to report in at all. */
export const LOAD_TIMEOUT_MS = 2 * 60_000;
/** How often the watchdog looks while on probation: one plugin list and one small file read. */
export const WATCH_EVERY_MS = 15_000;

/**
 * Whether the update stuck. Rolls back when Paseo reports the plugin failed, when the new version reports an error
 * during probation, or when it never reports in. A disabled plugin is the developer's choice: no rollback.
 * @param {{ now: number; appliedAt: number; to: string; plugin: { status: "running" | "disabled" | "failed" | "missing"; version: string | null; error: string | null }; heartbeat: { version: string; at: number; error: string | null } | null }} input
 * @returns {{ verdict: "wait" } | { verdict: "ok" } | { verdict: "rollback"; reason: string }}
 */
export function probation({ now, appliedAt, to, plugin, heartbeat, probationMs = PROBATION_MS, loadTimeoutMs = LOAD_TIMEOUT_MS }) {
  const elapsed = now - appliedAt;
  if (plugin.status === "disabled") return { verdict: "ok" };
  if (plugin.status === "failed") return { verdict: "rollback", reason: plugin.error ? `It failed to load: ${plugin.error}` : "It failed to load." };
  if (plugin.status === "missing") return { verdict: "rollback", reason: "Paseo no longer lists Follow-up." };
  if (plugin.version && plugin.version !== to) return { verdict: "rollback", reason: `Paseo still runs ${plugin.version}.` };
  const mine = heartbeat && heartbeat.version === to && heartbeat.at >= appliedAt ? heartbeat : null;
  if (mine?.error) return { verdict: "rollback", reason: `It reported an error: ${mine.error}` };
  if (!mine) return elapsed >= loadTimeoutMs ? { verdict: "rollback", reason: "It didn't start within two minutes." } : { verdict: "wait" };
  return elapsed >= probationMs ? { verdict: "ok" } : { verdict: "wait" };
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
// The `ws` package beside Paseo's client, so a socket listener is reached too (daemon-clients-reach-every-listener).
function socketOptions(clientEntry) {
  const ws = socketBesideClient(clientEntry);
  return ws ? { webSocketFactory: daemonSocketFactory(ws, homedir()) } : {};
}
const clip = (text, n = 300) => String(text ?? "").replace(/\s+/g, " ").trim().slice(0, n);

/**
 * One install. `job`: { directory, pluginId, from, to, integrity, tarball, clientEntry, daemon, rollbackOnly? }.
 * `job.timing` ({ probationMs, loadTimeoutMs, watchEveryMs }) shortens the watch for the isolated update harness only.
 * `io` is injectable for tests: { connect(), now(), sleep(ms) }.
 */
export async function run(job, io = {}) {
  const now = io.now ?? Date.now;
  const timing = job.timing ?? {};
  const wait = io.sleep ?? sleep;
  const log = event => appendFile(join(job.directory, "updates.jsonl"), `${JSON.stringify({ at: now(), from: job.from, to: job.to, ...event })}\n`, { mode: 0o600 });
  const connect = io.connect ?? (async () => {
    const { DaemonClient } = createRequire(import.meta.url)(job.clientEntry);
    const client = new DaemonClient({ ...job.daemon, ...socketOptions(job.clientEntry), clientId: "follow-up-updater" });
    await client.connect();
    return client;
  });
  let client = null;
  const daemon = async () => {
    if (client) return client;
    client = await connect();
    return client;
  };
  const drop = async () => { const c = client; client = null; await c?.close?.().catch?.(() => undefined); };
  /** preview + apply to `version`; `expect` pins the reviewed artifact. Returns null or the reason it failed. */
  const install = async (version, expect) => {
    const c = await daemon();
    const previews = await c.previewPluginUpdates({ pluginId: job.pluginId, target: { kind: "npm", version } });
    const preview = previews.find(p => p.id === job.pluginId);
    if (!preview) return "Paseo doesn't list Follow-up.";
    if (preview.outcome === "error") return clip(preview.error) || "Paseo couldn't prepare it.";
    if (preview.outcome === "current") return null;
    if (preview.outcome !== "update" || !preview.proposal) return `Paseo can't update this install (${preview.outcome}).`;
    const target = preview.proposal.target;
    if (expect && (target.kind !== "npm" || target.integrity !== expect.integrity || target.resolved !== expect.tarball)) return "npm now serves a different file than the one Follow-up checked.";
    const [result] = await c.applyPluginUpdates([preview.proposal]);
    if (!result || result.outcome !== "updated") return clip(result?.error) || "Paseo couldn't install it.";
    return null;
  };
  const observe = async () => {
    let plugin;
    try {
      const rows = await (await daemon()).listPlugins();
      const row = rows.find(p => p.id === job.pluginId);
      plugin = row ? { status: row.status, version: row.installation?.currentRevision ?? null, error: row.error ?? null } : { status: "missing", version: null, error: null };
    } catch {
      await drop();
      return null; // the daemon is busy reloading: look again next round
    }
    const heartbeat = await readFile(join(job.directory, "heartbeat.json"), "utf8").then(JSON.parse, () => null);
    return { plugin, heartbeat };
  };
  const rollback = async reason => {
    await log({ event: "rolling-back", reason });
    let failed = null;
    try { failed = await install(job.from, null); } catch (e) { failed = clip(e?.message ?? e); await drop(); }
    if (failed) await log({ event: "rollback-failed", reason: `${reason} Going back to ${job.from} failed too: ${failed}` });
    else await log({ event: "rolled-back", reason });
  };

  try {
    await log({ event: "installing", pid: process.pid });
    // The new worker can report in before apply returns, so probation counts from before the install started.
    const appliedAt = now();
    let failed;
    try { failed = await install(job.to, { integrity: job.integrity, tarball: job.tarball }); } catch (e) { failed = clip(e?.message ?? e) || "Paseo couldn't install it."; await drop(); }
    if (failed) { await log({ event: "failed", reason: failed }); return "failed"; }
    await log({ event: "applied", pid: process.pid });
    for (;;) {
      await wait(timing.watchEveryMs ?? WATCH_EVERY_MS);
      const seen = await observe();
      if (!seen) { if (now() - appliedAt >= (timing.loadTimeoutMs ?? LOAD_TIMEOUT_MS) * 2) { await rollback("Paseo stopped answering after the update."); return "rolled-back"; } continue; }
      const verdict = probation({ now: now(), appliedAt, to: job.to, ...seen, ...timing });
      if (verdict.verdict === "ok") { await log({ event: "updated" }); return "updated"; }
      if (verdict.verdict === "rollback") { await rollback(verdict.reason); return "rolled-back"; }
    }
  } finally {
    await drop();
    await rm(join(job.directory, "update-watchdog.lock"), { force: true }).catch(() => undefined);
  }
}

/**
 * 2.0's one-time move to the new plugin id (server/plugin-move.ts starts it, under the same quiet rule as an update).
 * Paseo never changes an installed plugin's id, so an upgraded install still runs under 1.x's. The move:
 *   1. copies plugin-settings/<old>/ to plugin-settings/<new>/ (Paseo deletes a plugin's settings when it's removed);
 *   2. disables the old id, so there is never a second worker (this stops the worker that started the move);
 *   3. installs the same version from npm, which takes the manifest's id;
 *   4. watches it like an update (probation);
 *   5. removes the old id only once the new one passed.
 * Any failure removes the new id and enables the old one again, which is still on disk.
 * `job`: { kind: "move", directory, oldId, newId, packageName, version, settingsRoot, clientEntry, daemon, timing? }.
 */
/** Install sources for a registry install's move: the bare id first, then host/owner/slug for an HTTPS registry. */
export function registrySources(registry) {
  const out = [registry.id];
  try { const url = new URL(registry.url); if (url.protocol === "https:") out.push(`${url.host}/${registry.id}`); } catch { /* bare id only */ }
  return out;
}

export async function runMove(job, io = {}) {
  const now = io.now ?? Date.now;
  const timing = job.timing ?? {};
  const wait = io.sleep ?? sleep;
  const log = event => appendFile(join(job.directory, "updates.jsonl"), `${JSON.stringify({ at: now(), from: job.version, to: job.version, ...event })}\n`, { mode: 0o600 });
  const connect = io.connect ?? (async () => {
    const { DaemonClient } = createRequire(import.meta.url)(job.clientEntry);
    const client = new DaemonClient({ ...job.daemon, ...socketOptions(job.clientEntry), clientId: "follow-up-mover" });
    await client.connect();
    return client;
  });
  let client = null;
  const daemon = async () => client ??= await connect();
  const drop = async () => { const c = client; client = null; await c?.close?.().catch?.(() => undefined); };
  // Disabling Follow-up reloads plugins, which can drop this connection: reconnect once. Any other error is the answer.
  const dropped = e => /clos|connect|socket|ECONN|EPIPE|timed? ?out|not open/i.test(String(e?.message ?? e));
  const retry = async action => { try { return await action(await daemon()); } catch (e) { if (!dropped(e)) throw e; await drop(); return action(await daemon()); } };
  const copySettings = io.copySettings ?? (async () => {
    const from = join(job.settingsRoot, job.oldId), to = join(job.settingsRoot, job.newId);
    if (!await stat(from).then(() => true, () => false) || await stat(to).then(() => true, () => false)) return;
    await cp(from, to, { recursive: true, preserveTimestamps: true });
  });
  const observe = async () => {
    let plugin;
    try {
      const rows = await (await daemon()).listPlugins();
      const row = rows.find(p => p.id === job.newId);
      plugin = row ? { status: row.status, version: row.installation?.currentRevision ?? null, error: row.error ?? null } : { status: "missing", version: null, error: null };
    } catch { await drop(); return null; }
    const heartbeat = await readFile(join(job.directory, "heartbeat.json"), "utf8").then(JSON.parse, () => null);
    return { plugin, heartbeat };
  };
  const rollback = async reason => {
    await log({ event: "move-rolling-back", reason });
    let failed = null;
    try { await retry(c => c.removePlugin(job.newId)).catch(() => undefined); await retry(c => c.enablePlugin(job.oldId)); }
    catch (e) { failed = clip(e?.message ?? e); }
    await log(failed ? { event: "move-rollback-failed", reason: `${reason} Enabling ${job.oldId} again failed too: ${failed}` } : { event: "move-rolled-back", reason });
    return failed ? "move-rollback-failed" : "move-rolled-back";
  };
  try {
    await log({ event: "moving", pid: process.pid, oldId: job.oldId, newId: job.newId });
    try { await copySettings(); } catch (e) { await log({ event: "move-failed", reason: `Couldn't copy Follow-up's settings: ${clip(e?.message ?? e)}` }); return "move-failed"; }
    try { await retry(c => c.disablePlugin(job.oldId)); } catch (e) { await log({ event: "move-failed", reason: `Couldn't disable ${job.oldId}: ${clip(e?.message ?? e)}` }); return "move-failed"; }
    const appliedAt = now();
    // An npm install reinstalls the same version. A registry install (Paseo's plugin list) can only take its registry's
    // reviewed pin, so it reinstalls from that registry: the bare owner/slug resolves against the daemon's default
    // registry, host/owner/slug names an HTTPS one. Probation then watches whatever version the pin installed.
    let to = job.version;
    try {
      const sources = job.registry ? registrySources(job.registry) : [`npm:${job.packageName}@${job.version}`];
      for (let i = 0; ; i++) {
        try { await retry(c => c.installPluginSource({ source: sources[i] })); break; }
        catch (e) { if (i === sources.length - 1) throw e; }
      }
    } catch (e) { return await rollback(`Installing as ${job.newId} failed: ${clip(e?.message ?? e)}`); }
    if (job.registry) {
      const row = (await retry(c => c.listPlugins()).catch(() => [])).find(p => p.id === job.newId);
      const from = row?.installation?.identity?.registry;
      if (!from || from.url !== job.registry.url || from.id !== job.registry.id)
        return await rollback(`Paseo installed ${job.newId} from ${from?.url ? `${from.url} (${from.id})` : "outside a plugin registry"}, not from ${job.registry.url} (${job.registry.id}).`);
      to = row.installation?.currentRevision ?? job.version;
    }
    await log({ event: "move-installed", ...(to !== job.version ? { installed: to } : {}) });
    for (;;) {
      await wait(timing.watchEveryMs ?? WATCH_EVERY_MS);
      const seen = await observe();
      if (!seen) { if (now() - appliedAt >= (timing.loadTimeoutMs ?? LOAD_TIMEOUT_MS) * 2) return await rollback("Paseo stopped answering after the move."); continue; }
      const verdict = probation({ now: now(), appliedAt, to, ...seen, ...timing });
      if (verdict.verdict === "rollback") return await rollback(verdict.reason);
      if (verdict.verdict === "ok") break;
    }
    try { await retry(c => c.removePlugin(job.oldId)); }
    catch (e) { await log({ event: "moved", warning: `The old id is still installed (disabled): ${clip(e?.message ?? e)}` }); return "moved"; }
    await log({ event: "moved" });
    return "moved";
  } finally {
    await drop();
    await rm(join(job.directory, "update-watchdog.lock"), { force: true }).catch(() => undefined);
  }
}

// Run as a script: the job comes in the environment (it carries the daemon password, so never on the command line).
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) void (async () => {
  const job = JSON.parse(process.env.FOLLOW_UP_UPDATE_JOB ?? "null");
  delete process.env.FOLLOW_UP_UPDATE_JOB;
  if (!job) process.exit(2);
  await writeFile(join(job.directory, "update-watchdog.lock"), JSON.stringify({ pid: process.pid, to: job.to }), { mode: 0o600 });
  await (job.kind === "move" ? runMove(job) : run(job)).catch(async e => {
    await appendFile(join(job.directory, "updates.jsonl"), `${JSON.stringify({ at: Date.now(), from: job.from, to: job.to, event: "failed", reason: clip(e?.message ?? e) || "The installer stopped." })}\n`).catch(() => undefined);
  });
  process.exit(0);
})();
