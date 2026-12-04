import { appendFile, mkdir, readFile, rename, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { ceilingVerdict, countLastHour, HOUR_MS, MODEL_CEILING, parseUsageLine, type CeilingVerdict, type UsageRow } from "../shared/usage-record";

/** The record rolls to `usage.jsonl.1` past this size: a year of normal use is a few MB, so this keeps weeks. */
export const USAGE_MAX_BYTES = 2 * 1024 * 1024;
export const USAGE_FILE = "usage.jsonl";

/**
 * The usage record (shared/usage-record.ts): appends one row per model call and answers the hourly ceiling from the
 * last hour it holds in memory. The hour is read back from the file on first use, so a worker restart (a reload, an
 * update) never resets the ceiling. Writing never fails a call.
 */
export class UsageRecord {
  private recent: UsageRow[] | null = null;
  private loading: Promise<UsageRow[]> | null = null;
  private writes: Promise<void> = Promise.resolve();
  constructor(readonly path: string, private now: () => number = Date.now) {}

  /** The last hour's rows (loaded once from the file). */
  private async hour(): Promise<UsageRow[]> {
    if (this.recent) return this.prune(this.recent);
    this.loading ??= readRows(this.path, this.now() - HOUR_MS).then(rows => { this.recent = rows; return rows; });
    return this.prune(await this.loading);
  }
  private prune(rows: UsageRow[]): UsageRow[] {
    const from = this.now() - HOUR_MS;
    while (rows.length && Date.parse(rows[0].at) <= from) rows.shift();
    return rows;
  }

  async append(row: UsageRow): Promise<void> {
    (await this.hour()).push(row);
    this.writes = this.writes.then(async () => {
      try {
        await mkdir(dirname(this.path), { recursive: true, mode: 0o700 });
        if (((await stat(this.path).catch(() => null))?.size ?? 0) > USAGE_MAX_BYTES) await rename(this.path, `${this.path}.1`).catch(() => undefined);
        await appendFile(this.path, JSON.stringify(row) + "\n", { mode: 0o600 });
      } catch { /* the record never fails a call */ }
    });
    await this.writes;
  }

  /** Whether one more background job fits the rolling hour. */
  async ceiling(limits: { tokensPerHour: number; callsPerHour: number } = MODEL_CEILING): Promise<CeilingVerdict> {
    return ceilingVerdict(await this.hour(), this.now(), limits);
  }
  async countLastHour(match: (r: UsageRow) => boolean): Promise<number> {
    return countLastHour(await this.hour(), this.now(), match);
  }
}

/** Every row since `sinceMs`, oldest first, from the record and its rolled file. A stats page reads it. */
export async function readUsage(directory: string, sinceMs: number): Promise<UsageRow[]> {
  return readRows(join(directory, USAGE_FILE), sinceMs);
}

async function readRows(path: string, sinceMs: number): Promise<UsageRow[]> {
  const out: UsageRow[] = [];
  for (const file of [`${path}.1`, path]) {
    const text = await readFile(file, "utf8").catch(() => "");
    for (const line of text.split("\n")) {
      if (!line) continue;
      const row = parseUsageLine(line);
      if (row && Date.parse(row.at) > sinceMs) out.push(row);
    }
  }
  return out.sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
}
