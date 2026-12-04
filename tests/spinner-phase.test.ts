// spinners-turn-in-step (AGENTS.md invariant 207). 2026-12-02, the developer: the "working" spinners are "at different
// times for each workspace … it's lined up, just the animation itself of the icon is at different times". Root cause:
// react-native-web's ActivityIndicator spins with a CSS animation that starts when its element mounts, so rows that
// turned Working at different times spun at different angles. Now every spinner runs from one origin (shared/spin.ts),
// set by client/motion.tsx `inStep`. The browser half: scripts/screenshots.mjs --only spinner-phase.
import test from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { spinAngle, spinStart } from "../shared/spin";
import { INVARIANTS } from "../shared/status-invariants";
import { workspace } from "./fixtures";

register("./support/native/hooks.mjs", import.meta.url);
const { inStep } = await import("../client/motion");

/** A stand-in for a DOM element whose CSS spin started when it mounted (`startTime` = the mount time). */
const element = (mountedAt: number) => {
  const animation = { startTime: mountedAt as number | null, timeline: { currentTime: mountedAt + 10 } };
  return { animation, el: { getAnimations: () => [animation] } };
};

test("two spinners mounted at different times show the same angle once pinned", () => {
  const a = element(1_000), b = element(1_375);
  const now = 5_000;
  assert.notEqual(spinAngle(a.animation.startTime!, now, 750), spinAngle(b.animation.startTime!, now, 750), "the stand-ins start out of step");
  inStep(a.el); inStep(b.el);
  assert.equal(a.animation.startTime, b.animation.startTime);
  assert.equal(spinAngle(a.animation.startTime!, now, 750), spinAngle(b.animation.startTime!, now, 750));
});

test("a spinner that mounts later joins the shared phase", () => {
  for (const mountedAt of [0, 1, 374, 750, 123_456]) assert.equal(spinStart(mountedAt), spinStart(0));
});

test("inStep never throws on an element without Web Animations", () => {
  assert.doesNotThrow(() => inStep(null));
  assert.doesNotThrow(() => inStep({}));
  assert.doesNotThrow(() => inStep({ getAnimations: () => { throw new Error("no"); } }));
});

test("invariant: spinners-turn-in-step holds", () => {
  const inv = INVARIANTS.find(i => i.id === "spinners-turn-in-step");
  assert.ok(inv);
  assert.equal(inv.check(workspace() as never, Date.now()), null);
});
