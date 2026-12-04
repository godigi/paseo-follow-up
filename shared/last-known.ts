import type { z } from "zod";

/**
 * a-client-restart-never-blanks-follow-up (invariant 213). Paseo can stop and start a plugin's client at any time: a
 * plugin reload, a reconnect with a new client, and on Paseo 0.19's web app every popstate navigation (browser Back,
 * Workspace Switcher's fallback). The new client used to start with empty stores, so the header button, the pill, the
 * sidebar badge, Home and the workspace view vanished or drew empty until the worker's feeds answered (seconds on a
 * busy host). Each store now keeps its last state in sessionStorage when the client stops, and the next client draws
 * from it on its first frame; the feeds' first events then replace it.
 *
 * Pure: the record's shape, its size bound and its checks. client/last-known.ts reads and writes sessionStorage.
 */

/** Bump when a kept value's meaning changes in a way its schema can't tell. */
export const LAST_KNOWN_FORMAT = 1;
export const LAST_KNOWN_PREFIX = "follow-up:last-known:";
/** Per store. sessionStorage holds about 5 MB per origin and Paseo uses it too; past this a store keeps nothing. */
export const LAST_KNOWN_MAX_CHARS = 1_000_000;
/** A record older than this is not drawn: a tab left hidden for hours shows the worker's answer, not a stale list. */
export const LAST_KNOWN_MAX_AGE_MS = 6 * 3600_000;

/** `host`: the Paseo host (serverId) whose client kept it, when that client knew it. */
type Record = { format: number; at: number; value: unknown; host?: string };

/** The stored text for `value`, or null when there is nothing to keep or it is too large to keep. */
export function encodeLastKnown(value: unknown, now: number, maxChars = LAST_KNOWN_MAX_CHARS, host: string | null = null): string | null {
  if (value === null || value === undefined) return null;
  let text: string;
  try { text = JSON.stringify({ format: LAST_KNOWN_FORMAT, at: now, value, ...(host ? { host } : {}) } satisfies Record); } catch { return null; }
  return text.length <= maxChars ? text : null;
}

/**
 * The kept value if it is this format, recent, kept for this host and still matches `schema` (a Follow-up update can
 * change a shape). A record and a reader that both know their host must name the same one: the desktop app switching
 * from one host to another in the same page never draws the first host's lists under the second. When either side
 * doesn't know its host, one host per page is assumed, as `lastKnownAllowed` already ensures.
 */
export function decodeLastKnown<S extends z.ZodTypeAny>(text: string | null, schema: S, now: number, maxAgeMs = LAST_KNOWN_MAX_AGE_MS, host: string | null = null): z.output<S> | null {
  if (!text) return null;
  let record: Partial<Record>;
  try { record = JSON.parse(text) as Partial<Record>; } catch { return null; }
  if (!record || record.format !== LAST_KNOWN_FORMAT || typeof record.at !== "number" || now - record.at > maxAgeMs || record.at - now > 60_000) return null;
  if (host && typeof record.host === "string" && record.host !== host) return null;
  const parsed = schema.safeParse(record.value);
  return parsed.success ? parsed.data : null;
}

/** The serverId in a Paseo route (`/h/<serverId>/…`), or null. */
export function routeHost(pathname: string | null | undefined): string | null {
  const m = /^\/h\/([^/?#]+)/.exec(pathname ?? "");
  if (!m) return null;
  try { return decodeURIComponent(m[1]!); } catch { return null; }
}

/**
 * Whose state is kept. One page can run Follow-up for several hosts (the desktop app with two hosts): their clients
 * can't tell their own record from another host's, so with more than one alive nothing is drawn from or kept, and
 * what was kept is dropped.
 */
export function lastKnownAllowed(aliveClients: number): boolean {
  return aliveClients <= 1;
}
