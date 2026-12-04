import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { register } from "node:module";
import { createElement } from "react";
import { MOVE_TEST_IDS } from "../client/move-testids";
import { LATER_CHOICES } from "../shared/row-menu";

register("./support/native/hooks.mjs", import.meta.url);
type Node = { type: unknown; props: Record<string, unknown> };
const { create, act } = await import("react-test-renderer" as string) as {
  create: (el: unknown) => { root: { findAll(f: (n: Node) => boolean): Node[] }; unmount(): void };
  act: (f: () => void | Promise<void>) => Promise<void>;
};
const { Button } = await import("../client/kit");
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const source = (path: string) => readFile(new URL(`../${path}`, import.meta.url), "utf8");

test("move selectors are a stable public automation contract", () => {
  assert.deepEqual(MOVE_TEST_IDS, {
    signOff: "follow-up-move-sign-off",
    signOffNext: "follow-up-move-sign-off-next",
    later: "follow-up-move-later",
  });
  assert.deepEqual(LATER_CHOICES.map(([id]) => `${MOVE_TEST_IDS.later}-${id}`), [
    "follow-up-move-later-hour",
    "follow-up-move-later-tonight",
    "follow-up-move-later-tomorrow",
    "follow-up-move-later-next-event",
  ]);
});

test("every pill, pane-head and phone-dock move keeps the shared selector", async () => {
  // Home has two pane-head branches (with and without a live agent) and a phone dock.
  for (const [file, copies] of [["client/pill.tsx", 1], ["client/home.tsx", 3]] as const) {
    const text = await source(file);
    // Titles come through the translation layer (invariant 199), so a move is found by its text key.
    for (const [title, key] of [["moves.signOff", "signOff"], ["moves.signOffNext", "signOffNext"], ["moves.laterOpen", "later"], ["moves.later", "later"]]) {
      // Where questions show, Home's Later names the flag it moves: the same move, so the same selector.
      const named = text.replaceAll("title={laterOpenTitle}", 'title={tr("moves.laterOpen")}').replaceAll('title={tr(mixed ? "moves.snoozeFlagShort" : "moves.later")}', 'title={tr("moves.later")}');
      const buttons = [...named.matchAll(/<Button\b(?:(?!\/>)[\s\S])*?\btitle=\{tr\("([^"]+)"\)\}/g)].filter(m => m[1] === title);
      const expected = key !== "later" ? copies : file === "client/pill.tsx" ? 0 : title === "moves.later" ? 1 : 2;
      assert.equal(buttons.length, expected, `${file}: ${title} render sites`);
      for (const [button] of buttons) assert.ok(button.includes(`testID={MOVE_TEST_IDS.${key}}`), `${file}: ${title} keeps its selector`);
    }
    if (file === "client/pill.tsx") {
      assert.match(text, /<View testID=\{MOVE_TEST_IDS.later\}/, "inline Later choices share the trigger's base selector");
      assert.match(text, /<Chip key=\{id\} testID=\{`\$\{MOVE_TEST_IDS.later\}-\$\{id\}`\}/, "each choice has its own stable suffix");
      assert.match(text, /<Pressable testID=\{testID\} accessibilityRole="button" accessibilityLabel=\{`\$\{laterLabel\}:/, "the chip selector reaches the pressable");
    } else {
      const inlineChoices = [...text.matchAll(/<Button\b[^\n]*\bkey=\{k\}[^\n]*\btitle=\{label\}/g)];
      assert.equal(inlineChoices.length, 2, "both pane-head branches render inline Later choices");
      for (const [button] of inlineChoices)
        assert.ok(button.includes('testID={`${MOVE_TEST_IDS.later}-${k}`}'), "each pane-head choice uses the pill's suffix ID");
      assert.match(text, /laterTimes\.map\(\(\[k, label\]\) => <Pressable key=\{k\} testID=\{`\$\{MOVE_TEST_IDS.later\}-\$\{k\}`\}/, "phone sheet choices use the same suffix IDs");
    }
  }
});

test("Button forwards each move selector to its native pressable, preserving the focus id", async () => {
  const theme = { colors: new Proxy({}, { get: () => "#888888" }) } as never;
  const ids = [...Object.values(MOVE_TEST_IDS), ...LATER_CHOICES.map(([id]) => `${MOVE_TEST_IDS.later}-${id}`)];
  for (const compact of [false, true]) for (const testID of ids) {
    let tree!: ReturnType<typeof create>;
    await act(() => { tree = create(createElement(Button, { title: "Move", onPress() {}, theme, compact, testID, nativeID: "follow-up-pane-primary" })); });
    try {
      const buttons = tree.root.findAll(n => typeof n.type === "string" && n.props.testID === testID);
      assert.equal(buttons.length, 1);
      assert.equal(buttons[0].props.accessibilityRole, "button");
      assert.equal(typeof buttons[0].props.onPress, "function");
      assert.equal(buttons[0].props.nativeID, "follow-up-pane-primary");
    } finally { await act(() => tree.unmount()); }
  }
});
