import { readFileSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";
/**
 * What scripts/build.mjs ships for a source file: the file with each import of a plain-JS module under shared/ or
 * server/ (shared/agent-text.mjs, shared/turn-checks.mjs, server/daemon-url.mjs and the kit's
 * server/daemon-endpoint/) replaced by that module's text, once, depth first. The agent hook, the stdio bridge and the
 * update watchdog run from the data directory as single files, so they can't import anything beside them; in the
 * repository they import it like any module. A module inlined this way imports nothing but other such modules and
 * `node:` built-ins (only a server/ one may: Paseo's compiler keeps Node out of shared/), and keeps its private names
 * from colliding with the file it lands in (a duplicate name fails the build's syntax check). A `node:` import that
 * binds only names an earlier line already imported the same way is dropped, so the vendored kit module can import
 * `createRequire` like the file it lands in.
 */
const IMPORT = /^import \{[^}]*\} from "(\.{1,2}\/[^"]+\.mjs)";$/;
const BUILTIN = /^import \{([^}]*)\} from "(node:[^"]+)";$/;
export function inlineShared(path, root = resolve(import.meta.dirname, ".."), seen = new Set(), bound = new Map()) {
  const out = [];
  for (const line of readFileSync(path, "utf8").split("\n")) {
    const builtin = BUILTIN.exec(line);
    if (builtin) {
      // local name -> "node:module imported-name"
      const names = builtin[1].split(",").map(s => s.trim()).filter(Boolean).map(s => { const [imported, local = imported] = s.split(/\s+as\s+/); return [local, `${builtin[2]} ${imported}`]; });
      if (names.every(([local, from]) => bound.get(local) === from)) continue;
      for (const [local, from] of names) bound.set(local, from);
      out.push(line);
      continue;
    }
    const m = IMPORT.exec(line);
    const target = m ? resolve(dirname(path), m[1]) : null;
    if (!target || !/^(?:shared|server)\//.test(relative(root, target))) { out.push(line); continue; }
    if (seen.has(target)) continue;
    seen.add(target);
    out.push(`// ---- inlined from ${relative(root, target)} by scripts/build.mjs ----`, ...inlineShared(target, root, seen, bound).split("\n"), `// ---- end of ${relative(root, target)} ----`);
  }
  return out.join("\n");
}
