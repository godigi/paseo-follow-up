import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { register } from "node:module";
import { createElement } from "react";
import { MOVE_TEST_IDS } from "../client/move-testids";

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
});

test("every pill, pane-head and phone-dock move keeps the shared selector", async () => {
  // Home has two pane-head branches (with and without a live agent) and a phone dock.
  for (const [file, copies] of [["client/pill.tsx", 1], ["client/home.tsx", 3]] as const) {
    const text = await source(file);
    // Titles come through the translation layer (invariant 199), so a move is found by its text key.
    for (const [title, key] of [["moves.signOff", "signOff"], ["moves.signOffNext", "signOffNext"], ["moves.laterOpen", "later"], ["moves.later", "later"]]) {
      const buttons = [...text.matchAll(/<Button\b(?:(?!\/>)[\s\S])*?\btitle=\{tr\("([^"]+)"\)\}/g)].filter(m => m[1] === title);
      const expected = key !== "later" ? copies : file === "client/pill.tsx" ? 0 : title === "moves.later" ? 1 : 2;
      assert.equal(buttons.length, expected, `${file}: ${title} render sites`);
      for (const [button] of buttons) assert.ok(button.includes(`testID={MOVE_TEST_IDS.${key}}`), `${file}: ${title} keeps its selector`);
    }
    if (file === "client/pill.tsx") {
      assert.match(text, /<View testID=\{MOVE_TEST_IDS.later\}/, "inline Later choices share the trigger's base selector");
      assert.match(text, /<Chip key=\{id\} testID=\{`\$\{MOVE_TEST_IDS.later\}-\$\{id\}`\}/, "each choice has its own stable suffix");
      assert.match(text, /<Pressable testID=\{testID\} accessibilityRole="button" accessibilityLabel=\{`\$\{laterLabel\}:/, "the chip selector reaches the pressable");
    }
  }
});

test("Button forwards each move selector to its native pressable, preserving the focus id", async () => {
  const theme = { colors: new Proxy({}, { get: () => "#888888" }) } as never;
  for (const compact of [false, true]) for (const testID of Object.values(MOVE_TEST_IDS)) {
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
