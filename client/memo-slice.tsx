import { memo, type ComponentType } from "react";
import type { Workspace } from "../shared/model";

/**
 * A card that redraws only when what it reads changes (invariant 196's update budget, tests/view-cost.test.ts). Its
 * `workspace` is compared field by field (each field keeps its object across reads: react-query's structural sharing
 * in `useWorkspace`), leaving out the fields in `ignore` the card never reads; every other prop is compared by
 * identity, except callbacks, which the view rebuilds each render but which only call its stable setters. A fold
 * state a callback reads goes in as its own prop (`foldsKey`), so a fold still redraws the card.
 */
export function memoOnWorkspace<P extends { workspace: object }>(Card: ComponentType<P>, ignore: readonly (keyof Workspace)[]): ComponentType<P & { foldsKey?: string }> {
  const skip = new Set<string>(ignore as readonly string[]);
  const same = (a: P & { foldsKey?: string }, b: P & { foldsKey?: string }) => {
    for (const k of new Set([...Object.keys(a), ...Object.keys(b)])) {
      const x = (a as Record<string, unknown>)[k], y = (b as Record<string, unknown>)[k];
      if (k === "workspace") {
        const wa = x as Record<string, unknown>, wb = y as Record<string, unknown>;
        if (wa === wb) continue;
        for (const f of new Set([...Object.keys(wa), ...Object.keys(wb)])) if (!skip.has(f) && wa[f] !== wb[f]) return false;
        continue;
      }
      if (typeof x === "function" && typeof y === "function") continue;
      if (x !== y) return false;
    }
    return true;
  };
  return memo(Card as ComponentType<P & { foldsKey?: string }>, same);
}
