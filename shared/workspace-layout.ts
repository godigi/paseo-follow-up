/**
 * The workspace view's layout (invariant 135, one-workspace-view): one view in Home's pane, the side panel and the
 * main tab, its layout from its own content width only, never from where it is mounted.
 *
 * - under `ROOMY_MIN` (560): one column, dense (icon buttons in the head, 5 the Chat section)
 * - `ROOMY_MIN` to `TWO_MIN` (760): one column, roomy (labelled buttons, 6 the Chat section)
 * - `TWO_MIN` to `THREE_MIN` (1100): two fixed columns: decide and talk on the left, the spec, links and work on the
 *   right (`columnWidths`); 8 the Chat section
 * - from `THREE_MIN`: three fixed columns, decide, talk, check: Needs you (the widest), the agent's chat, then the spec,
 *   links and work; 12 the Chat section
 *
 * Every card has one region (`regionOf`), whatever is open, answered or loading: nothing changes column, and no
 * column waits on another's height (invariant 196, fixed-regions). The head spans every column; each column scrolls on
 * its own, so the answer to a long question stays beside the chat and the PRs.
 */
export const ROOMY_MIN = 560;
export const TWO_MIN = 760;
export const THREE_MIN = 1100;

export type Tier = "dense" | "roomy" | "two" | "three";
export type Layout = { tier: Tier; columns: 1 | 2 | 3; dense: boolean; steps: number };

const STEPS: Record<Tier, number> = { dense: 5, roomy: 6, two: 8, three: 12 };

/** The tier for a content width. 0 (not measured yet) reads as one dense column, the narrowest place. */
export function layoutFor(width: number): Layout {
  const tier: Tier = width >= THREE_MIN ? "three" : width >= TWO_MIN ? "two" : width >= ROOMY_MIN ? "roomy" : "dense";
  return { tier, columns: tier === "three" ? 3 : tier === "two" ? 2 : 1, dense: tier === "dense", steps: STEPS[tier] };
}

/**
 * The fixed widths of the columns after the first, which takes the rest (Needs you's in three, decide-and-talk's in
 * two). Three: the chat, then the spec and work column, both a little wider as the view grows. Two: the work column.
 */
export function columnWidths(width: number): { chat: number; side: number } {
  if (width >= 1400) return { chat: 420, side: 380 };
  if (width >= 1240) return { chat: 380, side: 344 };
  if (width >= THREE_MIN) return { chat: 340, side: 300 };
  return { chat: 0, side: width >= 900 ? 344 : 300 };
}

/** The regions of the wide view: decide (Needs you), talk (the agent's chat), check (spec, links and work). */
export type Region = "decide" | "talk" | "check";
/** Every card the wide view draws, and where it goes. One table, so a card never picks its column by state. */
export const REGIONS = {
  shipped: "decide", needs: "decide", pointed: "decide", calm: "decide", questions: "decide", shown: "decide",
  agent: "talk", messages: "talk",
  links: "check", work: "check", history: "check", extras: "check",
} as const satisfies Record<string, Region>;
export type CardKey = keyof typeof REGIONS;

/** Which column a region draws in: three columns keep one each; two put decide and talk together on the left. */
export function regionColumn(region: Region, columns: 1 | 2 | 3): number {
  if (columns === 1) return 0;
  if (columns === 2) return region === "check" ? 1 : 0;
  return region === "decide" ? 0 : region === "talk" ? 1 : 2;
}
