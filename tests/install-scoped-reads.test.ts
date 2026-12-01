import test from "node:test";
import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { testQueryClient } from "./support/query-client";
import { INSTALL_SCOPED_KEYS, onboardingKey, releaseNotesKey, reportInstalledVersion, updatesKey, watchInstalledVersion } from "../client/install-scope";

/**
 * Invariant 198 (`install-scoped-reads-follow-the-installed-version`). 2026-12-01, the developer after a live update
 * from 2.6.0-beta.14 to 2.6.0 under an open app: What's new from Settings showed 2.5.1 on top, no 2.6.0 and no
 * Installed tag, and didn't open by itself. The two versions' client code was identical, so Paseo kept the running
 * client and its query cache, and the release notes, read once per session, stayed beta.14's.
 */

const settle = async () => { for (let i = 0; i < 5; i++) await new Promise(r => setImmediate(r)); };

test("a read kept for the session refetches when the installed version changes, from any path that learns it", async () => {
  const cache = testQueryClient();
  const stop = watchInstalledVersion(cache);
  try {
    cache.setQueryData(releaseNotesKey, { version: "9.1.0-beta.3", notes: [] });
    cache.setQueryData(onboardingKey, { show: false });
    cache.setQueryData(updatesKey, { version: "9.1.0-beta.3" });
    await settle();
    for (const key of INSTALL_SCOPED_KEYS) assert.equal(cache.getQueryState(key)?.isInvalidated, false, `${key.join("/")} is fresh while the version holds`);
    // The update lands: the updater's view (a poll, an install's reply, a refetch) reads the new version.
    cache.setQueryData(updatesKey, { version: "9.1.0" });
    await settle();
    for (const key of INSTALL_SCOPED_KEYS) assert.equal(cache.getQueryState(key)?.isInvalidated, true, `${key.join("/")} refetches after 9.1.0 installs`);
  } finally { stop(); }
});

test("the release notes' own read counts: an older answer behind a newer version refetches", async () => {
  const cache = testQueryClient();
  const stop = watchInstalledVersion(cache);
  try {
    cache.setQueryData(updatesKey, { version: "9.1.0" });
    cache.setQueryData(releaseNotesKey, { version: "9.1.0-beta.3", notes: [] });
    await settle();
    assert.equal(cache.getQueryState(releaseNotesKey)?.isInvalidated, true, "notes from the old worker don't stay");
  } finally { stop(); }
});

test("the worker's own report counts: an app that reconnects after missing the update refetches", async () => {
  const cache = testQueryClient();
  const stop = watchInstalledVersion(cache);
  try {
    cache.setQueryData(releaseNotesKey, { version: "9.1.0-beta.3", notes: [] });
    cache.setQueryData(onboardingKey, { show: false });
    cache.setQueryData(updatesKey, { version: "9.1.0-beta.3" });
    reportInstalledVersion("9.1.0-beta.3");
    await settle();
    assert.equal(cache.getQueryState(releaseNotesKey)?.isInvalidated, false, "the same version changes nothing");
    // The home feed's first value from the new worker, replayed after the reconnect: no catalog event, no RPC reply.
    reportInstalledVersion("9.1.0");
    await settle();
    for (const key of [...INSTALL_SCOPED_KEYS, updatesKey]) assert.equal(cache.getQueryState(key)?.isInvalidated, true, `${key.join("/")} refetches`);
  } finally { stop(); }
});

test("every client read kept for the session is one the installed version refetches", async () => {
  const dir = join(import.meta.dirname, "..", "client");
  const keys = new Set(INSTALL_SCOPED_KEYS.map(k => k.join("/")));
  const named: Record<string, readonly string[]> = { releaseNotesKey, onboardingKey };
  const found: string[] = [];
  for (const file of await readdir(dir)) {
    if (!/\.tsx?$/.test(file)) continue;
    const src = await readFile(join(dir, file), "utf8");
    for (const line of src.split("\n")) {
      if (!/queryKey:/.test(line) || !/staleTime:\s*(Infinity|Number\.POSITIVE_INFINITY)/.test(line)) continue;
      const key = line.match(/queryKey:\s*([A-Za-z_][\w]*)/)?.[1];
      assert.ok(key && named[key] && keys.has(named[key]!.join("/")), `client/${file}: a read kept for the session (${line.trim().slice(0, 90)}) must use a key in INSTALL_SCOPED_KEYS`);
      found.push(key!);
    }
  }
  assert.deepEqual(found.sort(), ["onboardingKey", "releaseNotesKey"]);
});
