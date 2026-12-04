/**
 * spinners-turn-in-step (AGENTS.md invariant 207). Every spinner on a page shows the same angle at the same moment:
 * its turn is counted from one origin, the page's clock zero (`SPIN_ORIGIN`), never from when it mounted, so a
 * spinner that mounts later joins the shared phase. client/motion.tsx `Spinner` sets each web spinner's animation
 * `startTime` to `spinStart(mountedAt)`.
 *
 * 2026-12-02, the developer: "the \"working\" icon animation is … on a different position for each workspace … it's
 * lined up, just the animation itself of the icon is at different times for each workspace". react-native-web's
 * ActivityIndicator spins with a CSS animation that starts when its element mounts.
 */
export const SPIN_ORIGIN = 0;

/** The start time a spinner mounted at `mountedAt` (page clock, ms) runs from: the shared origin, whatever the mount. */
export const spinStart = (_mountedAt: number): number => SPIN_ORIGIN;

/** A spinner's angle in degrees at `now`, given the start time it runs from and its turn's length. */
export const spinAngle = (start: number, now: number, periodMs: number): number => (((now - start) % periodMs + periodMs) % periodMs) / periodMs * 360;
