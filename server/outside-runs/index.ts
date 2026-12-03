// Outside runs (docs/outside-runs.md): the readers behind the one host switch, Settings → Agents → "Show Progress runs"
// (agents.json `enable_outside_runs`, agents: set_agent_settings outside_runs.progress). Nothing else in Follow-up reads
// another plugin's files. Read-only (an-outside-run-is-read-only); an unknown format turns a reader off and says so
// (an-outside-run-turns-off-when-unknown).
import { homedir } from "node:os";
import { fitOutsideRun, type OutsideRun } from "../../shared/outside-run";
import { ProgressReader } from "./progress";

/** What Settings → Agents shows about the reader: the switch, whether a Progress file was seen, why it stopped. */
export type OutsideRunsStatus = { plugin: string; enabled: boolean; seen: boolean; unknownFormat: string | null; answersUnknown: boolean; ownerQuestionMode: "stop" | "work-around" | "keep-building" };

type Holder = { id: string };
/** Progress's plugin id in Paseo's plugin list. */
export const PROGRESS_PLUGIN_ID = "progress";
export const OWNER_READ_MS = 60_000;
/** The owner's state from Paseo's plugin list rows; null when the list isn't there. */
export function ownerFrom(rows: readonly { id: string; enabled?: boolean; status?: string }[] | null | undefined, id: string): "on" | "off" | "absent" | null {
  if (!rows) return null;
  const row = rows.find(r => r.id === id);
  if (!row) return "absent";
  return row.enabled === false || (row.status && !["running", "loaded", "ready"].includes(row.status)) ? "off" : "on";
}
export class OutsideRuns {
  /** The switch (absent in agents.json means on: unknown is not off). */
  enabled = true;
  /** A Progress file was seen on this host (Settings shows the row only then). */
  seen = false;
  /** Why Progress's run file reads as a format this reader doesn't know; the reader stays off for the host until restart. */
  unknownFormat: string | null = null;
  /** answers.json has a shape this reader doesn't know: only "Answered in Progress" and its re-check are off. */
  answersUnknown = false;
  /**
   * The owner plugin in Paseo's plugin list (`ownerFrom`): "on" (installed and enabled, its own pill shows in chats),
   * "off" (installed, disabled) or "absent" (uninstalled: its runs show nowhere). Null until read, or on a Paseo without
   * the list: read as on, so nothing is dropped on a guess.
   */
  owner: "on" | "off" | "absent" | null = null;
  /** Reads the owner's row from Paseo's plugin list; the worker sets it. At most once a minute (OWNER_READ_MS). */
  listPlugins: (() => Promise<readonly { id: string; enabled?: boolean; status?: string }[] | null>) | null = null;
  private ownerReadAt = -Infinity;
  private ownerReading: Promise<void> | null = null;
  /** Re-reads the owner's state when it's older than a minute; one read at a time, never throws. */
  async refreshOwner(now = Date.now()): Promise<void> {
    if (!this.listPlugins || now - this.ownerReadAt < OWNER_READ_MS) return this.ownerReading ?? undefined;
    this.ownerReadAt = now;
    this.ownerReading ??= this.listPlugins().then(rows => { this.owner = ownerFrom(rows, PROGRESS_PLUGIN_ID); }, () => undefined).finally(() => { this.ownerReading = null; });
    return this.ownerReading;
  }
  readonly progress: ProgressReader;
  /** The run file each workspace's run was read from, for the hook (scopes.json) and the stat a turn compares. */
  private files = new Map<string, string>();
  private composed = new Map<string, { base: object; answers: unknown; run: OutsideRun }>();
  /**
   * Called when a workspace's run file path appears, moves or goes. scopes.json carries it (Entry.runFile) but it isn't
   * store state, so the store's own change never rewrites scopes.json for it (index.server.ts wires the rewrite).
   */
  onFileChanged: (() => void) | null = null;
  private setFile(id: string, file: string | null): void {
    if ((this.files.get(id) ?? null) === file) return;
    if (file) this.files.set(id, file); else this.files.delete(id);
    this.onFileChanged?.();
  }
  constructor(home = homedir()) { this.progress = new ProgressReader(home); }

  /**
   * The workspace's outside run, or null (none, the switch off, the format unknown). One stat per call and a read only
   * when the file moved; the same object back while nothing changed, so a caller can skip by identity.
   */
  async read(w: Holder, cwds: readonly string[]): Promise<OutsideRun | null> {
    if (!this.enabled || this.unknownFormat) { this.setFile(w.id, null); return null; }
    // Uninstalled: its runs show nowhere (a run file left behind isn't a run anyone keeps).
    if (this.owner === "absent") { this.setFile(w.id, null); this.composed.delete(w.id); return null; }
    const found = await this.progress.read(w.id, cwds);
    if (!found || "missing" in found) {
      this.setFile(w.id, found ? found.missing : null);
      this.composed.delete(w.id); return null;
    }
    this.seen = true;
    this.setFile(w.id, found.file);
    if ("unknown" in found) { this.unknownFormat = found.unknown; console.warn(`[follow-up] Progress's run file has a format Follow-up doesn't know (${found.unknown}); stopped showing Progress runs.`); return null; }
    if (!found.run) { this.composed.delete(w.id); return null; }
    const answers = found.run.asks.length ? await this.progress.answers() : [];
    this.answersUnknown = answers === "unknown";
    const ownerOn = this.owner !== "off";
    const hit = this.composed.get(w.id);
    if (hit && hit.base === found.run && hit.answers === answers && hit.run.ownerOn === ownerOn) return hit.run;
    const there = (askedAt: string, id: string) => answers === "unknown" ? null : answers.find(a => a.workspaceId === w.id && a.questionId === id && a.askedAt === askedAt) ?? null;
    const run: OutsideRun = fitOutsideRun({
      plugin: "Progress", ...found.run, ownerOn,
      asks: found.run.asks.map(a => { const t = there(a.askedAt, a.id); return { ...a, answeredThere: t ? { state: t.state } : null }; }),
    });
    this.composed.set(w.id, { base: found.run, answers, run });
    return run;
  }
  /**
   * The run's asks whose answer hasn't reached the agent, read fresh, for Hand off main. It throws whenever they can't be known: a run file
   * this reader doesn't understand or can't open, or the switch off on a computer where Progress has been used (the
   * switch keeps Follow-up from reading its files). An uninstalled owner has none.
   */
  async openAsks(w: Holder, cwds: readonly string[]): Promise<number> {
    await this.refreshOwner();
    if (this.owner === "absent") return 0;
    if (this.unknownFormat) throw new Error("Progress's run file has a format Follow-up doesn't know");
    const used = await this.progress.readable(this.enabled ? cwds : []);
    if (!used) return 0;
    if (!this.enabled) throw new Error("Progress runs aren't shown (Settings, Agents), so its asks can't be checked");
    const run = await this.read(w, cwds);
    if (this.unknownFormat) throw new Error("Progress's run file has a format Follow-up doesn't know");
    return run && !run.finished ? run.asks.filter(a => a.answeredThere?.state !== "sent").length : 0;
  }
  /** The workspace's run file, or where it would be before a run starts; null while the switch is off or unknown. */
  file(workspaceId: string): string | null { return this.files.get(workspaceId) ?? null; }
  /** Drops what it holds for workspaces no longer tracked. */
  keep(workspaceIds: ReadonlySet<string>): void {
    for (const id of [...this.files.keys()]) if (!workspaceIds.has(id)) { this.files.delete(id); this.composed.delete(id); }
    this.progress.keep(new Set(this.files.values()));
  }
  async status(): Promise<OutsideRunsStatus> {
    return { plugin: "Progress", enabled: this.enabled, seen: this.seen, unknownFormat: this.unknownFormat, answersUnknown: this.answersUnknown, ownerQuestionMode: await this.progress.questionMode() };
  }
}
