/**
 * npm run i18n:export (docs/translations.md): writes Follow-up's English strings for translators, each with a note on
 * where it shows and what it does (locales/en.context.json), and English in the resource shape a translation copies
 * (locales/en.json). Then checks every locale file in locales/ has only keys English has, with the same placeholders.
 */
import { readdir, readFile, writeFile } from "node:fs/promises";
import { EN, exportEnglish, localeProblems } from "../shared/i18n";

const dir = new URL("../locales/", import.meta.url);
await writeFile(new URL("en.context.json", dir), `${JSON.stringify(exportEnglish(), null, 2)}\n`);
await writeFile(new URL("en.json", dir), `${JSON.stringify(EN, null, 2)}\n`);
const problems: string[] = [];
for (const file of (await readdir(dir)).filter(f => f.endsWith(".json") && f !== "en.context.json"))
  problems.push(...localeProblems(file.replace(/\.json$/, ""), JSON.parse(await readFile(new URL(file, dir), "utf8"))));
if (problems.length) { console.error(problems.join("\n")); process.exitCode = 1; }
else console.log(`Wrote locales/en.json and locales/en.context.json (${Object.keys(exportEnglish().strings).length} strings); every locale file checks out.`);
