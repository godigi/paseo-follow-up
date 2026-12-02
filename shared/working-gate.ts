import type { NeedItem } from "./attention";
import type { ListWorkspace as Workspace } from "./list";
import { mainWait } from "./send-decision";

/**
 * `a-working-agents-actions-wait`: while a workspace's main agent's turn runs, its Merge, Add reviewers and Send items
 * wait for the turn to end, since that turn may still change what they would act on. Every other kind shows, a new one
 * included. A view of the workspace's items only, never a write: `allNeeds` still lists them, nothing removes one while
 * it waits (server/dismiss.ts), and the inbox's flags aren't touched.
 */
const WAITING: ReadonlySet<NeedItem["kind"]> = new Set(["merge", "reviewers", "send"]);

/** The main agent's turn runs. Its permission prompt, background job, compaction or a Session Guard pause isn't one. */
export const mainTurnRunning = (w: Pick<Workspace, "mainBusy" | "runtimeBusy" | "backgroundBusy">): boolean => mainWait(w) === "turn";

/** Whether this item waits for the main agent's turn to end. */
export const waitsForTurn = (w: Pick<Workspace, "mainBusy" | "runtimeBusy" | "backgroundBusy">, item: Pick<NeedItem, "kind">): boolean => WAITING.has(item.kind) && mainTurnRunning(w);
