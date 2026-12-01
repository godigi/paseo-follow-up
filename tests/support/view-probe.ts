// The workspace view's cost, counted in Node (invariant 196's budgets, tests/view-cost.test.ts): the real
// `WorkspaceView` bundled with React Native's host components stubbed so that each draws its children and counts
// itself. A Text drawn is a unit of render work; an RPC call is a read or a write the view made.
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { build } from "esbuild";
import * as React from "react";

export type ViewProbe = {
  /** Texts and host views drawn since the probe started (each render of one counts once). */
  texts: number; views: number;
  /** RPC calls by name ("follow.get", ...). */
  rpcs: Record<string, number>;
  /** Every onLayout the view registered, latest last, with its testID. */
  layouts: { testID?: string; onLayout: (e: unknown) => void }[];
  /** Every text field's onChangeText, by its accessibility label. */
  inputs: { label?: string; onChangeText?: (text: string) => void }[];
};

export function newProbe(): ViewProbe { return { texts: 0, views: 0, rpcs: {}, layouts: [], inputs: [] }; }

/** WorkspaceView bundled for Node into `node_modules/.cache/<tag>`. Set `globalThis.__viewProbe` before rendering. */
export async function bundleView(root: string, tag: string): Promise<{ WorkspaceView: (p: Record<string, unknown>) => unknown }> {
  const dir = join(root, "node_modules", ".cache", tag);
  await mkdir(dir, { recursive: true });
  const stub = join(dir, "stub.cjs");
  // Named exports are listed (esbuild's CommonJS interop copies own keys), read from the client's own imports.
  const names = new Set<string>();
  for (const f of (await readdir(join(root, "client"))).filter(f => /\.tsx?$/.test(f))) {
    const src = await readFile(join(root, "client", f), "utf8");
    for (const m of src.matchAll(/import\s*(?:type\s*)?\{([^}]*)\}\s*from\s*"(react-native|@getpaseo\/plugin\/client(?:\/ui)?)"/g)) for (const n of m[1]!.split(",")) { const name = n.trim().replace(/^type\s+/, "").split(/\s+as\s+/)[0]; if (name) names.add(name); }
  }
  (globalThis as { __viewProbeReact?: unknown }).__viewProbeReact = React;
  await writeFile(stub, `const R = globalThis.__viewProbeReact;
const probe = () => globalThis.__viewProbe;
const pass = p => R.createElement(R.Fragment, null, typeof p.children === "function" ? p.children({}) : p.children ?? null);
const statics = new Set(["prototype", "$$typeof", "defaultProps", "displayName", "contextType", "contextTypes", "childContextTypes", "getDerivedStateFromProps", "propTypes", "compare", "render", "type", "then"]);
const deep = new Proxy(function Stub() {}, { get: (_t, k) => typeof k === "symbol" || statics.has(k) ? undefined : deep, construct: () => deep,
  apply: (_t, _self, args) => args[0] && typeof args[0] === "object" && !Array.isArray(args[0]) && args.length <= 2 ? pass(args[0]) : deep });
const View = R.forwardRef((p, _ref) => { probe().views++; if (p.onLayout) probe().layouts.push({ testID: p.testID, onLayout: p.onLayout }); return pass(p); });
const Text = p => { probe().texts++; return pass(p); };
const TextInput = R.forwardRef((p, _ref) => { probe().inputs.push({ label: p.accessibilityLabel ?? p.placeholder, onChangeText: p.onChangeText }); return null; });
const FlatList = p => R.createElement(R.Fragment, null, ...(p.data ?? []).map((item, index) => R.createElement(R.Fragment, { key: p.keyExtractor ? p.keyExtractor(item, index) : index }, p.renderItem({ item, index }))));
const useRpc = contract => async () => { const n = contract?.name ?? "?"; probe().rpcs[n] = (probe().rpcs[n] ?? 0) + 1; return {}; };
const special = { View, Text, TextInput, FlatList, useRpc, useWindowDimensions: () => ({ width: 1440, height: 900, scale: 1, fontScale: 1 }), Platform: { OS: "web", select: o => o.web ?? o.default }, StyleSheet: { create: s => s, hairlineWidth: 1, flatten: s => s }, AppState: { currentState: "active", addEventListener: () => ({ remove() {} }) }, AccessibilityInfo: { isReduceMotionEnabled: async () => false, addEventListener: () => ({ remove() {} }) },
  useToast: () => ({ show() {}, error() {} }), useTabState: (_k, _s, init) => R.useState(init), useAgent: () => null, useSubscription: () => undefined };
for (const name of ${JSON.stringify([...names])}) exports[name] = special[name] ?? deep;`);
  const out = join(dir, "view.mjs");
  await build({
    stdin: { contents: `export { WorkspaceView } from "./client/panel";`, resolveDir: root, loader: "ts" },
    bundle: true, format: "esm", platform: "node", outfile: out, logLevel: "silent", jsx: "automatic",
    alias: { "react-native": stub, "@getpaseo/plugin/client/ui": stub, "@getpaseo/plugin/client": stub },
    external: ["react", "react/*", "zod", "@tanstack/*", "@getpaseo/plugin", "lucide-react-native"],
  });
  return import(`${pathToFileURL(out).href}?t=${Date.now()}`) as Promise<{ WorkspaceView: (p: Record<string, unknown>) => unknown }>;
}
