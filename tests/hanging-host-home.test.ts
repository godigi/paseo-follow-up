import test from "node:test";
import assert from "node:assert/strict";
import { hangingHost } from "./support/hanging-host";
import "../server/daemon";

/**
 * `a-test-worker-never-runs-on-the-real-home`: server/daemon.ts fixes PASEO_HOME when it is first imported, so a test
 * that imported it before hangingHost() (this file does, on purpose) would run contribute() on the host's real Paseo
 * home, reading its config and writing plugin data there. It happened while Hand off main was written: the real worker
 * created a plugin data folder in the host's home. hangingHost refuses before any worker can start.
 */
test("a-test-worker-never-runs-on-the-real-home: a server module imported before the test host is refused", async () => {
  await assert.rejects(hangingHost(), /imported before the test host/);
});
