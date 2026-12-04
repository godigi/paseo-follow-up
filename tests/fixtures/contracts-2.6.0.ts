// The request contracts of the base release (2.6.0), frozen: the input schemas of answer-question, dismiss,
// dismiss-question and queue-action and its RPC names, copied verbatim. A client and a worker of different versions
// meet on these (tests/open-questions-occurrence.test.ts). Never update this file to follow the current contracts.
import { z } from "zod";
import { imageUploadsSchema } from "../../shared/images";

const idSchema = z.string().min(1).max(200);
const QUESTION_REF = /^(?:Progress )?Q\d+$/;

/** The input schemas, as 2.6.0 declared them (outputs left out: only requests cross the pairing). */
export const OLD_INPUTS = {
  "follow.answer-question": z.object({ workspaceId: idSchema, questionId: z.string().regex(QUESTION_REF), choice: z.string().trim().min(1).max(200), words: z.string().trim().max(2000).optional(), action: z.enum(["send", "copy", "chat", "resend"]),
  /** Pasted images (shared/images.ts): they ride the answer's message, on Send only. */
  images: imageUploadsSchema.optional() }),
  "follow.dismiss": z.strictObject({ workspaceId: idSchema.optional(), key: z.string().min(1).max(400).optional(), agentId: idSchema.optional(),
  /** A "Nobody's on it" row (it has no workspace), by its issue key: the queue's raise and Compass's asks on it alike. */
  issue: z.string().regex(/^[A-Za-z][A-Za-z0-9]*-\d+$/).max(30).optional(),
  /** One Compass suggestion, by its note id (New's Remove, or a row Compass alone put in Needs you). */
  compass: z.string().min(1).max(80).optional(), undo: z.boolean().optional() })
  .refine(i => [!!i.agentId, !!(i.workspaceId && i.key), !!i.issue, !!i.compass].filter(Boolean).length === 1, "Give workspaceId and key for a Needs-you item, agentId for an agent's brief, issue for a Nobody's-on-it row, or compass for a Compass suggestion."),
  "follow.dismiss-question": z.strictObject({ workspaceId: idSchema, questionId: z.string().regex(QUESTION_REF), undo: z.boolean().optional() }),
  "follow.queue-action": z.strictObject({ itemId: z.string().min(1).max(400), action: z.enum(["retry", "cancel"]) }),
};

/** Every RPC 2.6.0 registers. */
export const OLD_RPC_NAMES: readonly string[] = [
  "follow.list", "follow.get", "follow.activity", "follow.agent-status", "follow.agent-turn", "follow.agent-commands",
  "follow.sync", "follow.workspace-now", "follow.enroll", "follow.register-pr", "follow.obligation", "follow.done",
  "follow.acknowledge", "follow.control", "follow.refresh", "follow.activate", "follow.send", "follow.recover",
  "follow.exclude-stack", "follow.browser-exchange", "follow.browser-status", "follow.pr-control-status",
  "follow.prepare-pr-action", "follow.confirm-pr-action", "follow.check-pr-action", "follow.request-reviewers",
  "follow.reviewer-settings", "follow.save-reviewers", "follow.reviewer-suggestions", "follow.project-settings",
  "follow.set-project-tracking", "follow.follow-settings", "follow.set-follow-settings", "follow.priorities",
  "follow.workspace-about", "follow.rename-status", "follow.rename-workspace", "follow.usage", "follow.trust-bypass",
  "follow.refine-tasks", "follow.set-task-trigger", "follow.pr-owner", "follow.pr-workspaces", "follow.ask-question",
  "follow.record-answer", "follow.withdraw-question", "follow.dismiss-question", "follow.dismiss",
  "follow.answer-question", "follow.show", "follow.cards", "follow.card-media", "follow.card-act",
  "follow.workspace-spec", "follow.link-item", "follow.unlink-item", "follow.linked-items", "follow.set-linked-items",
  "follow.linked-index", "follow.inbox-list", "follow.inbox-act", "follow.needs-you", "follow.queue-list",
  "follow.queue-action", "follow.inbox-brief", "follow.brief-action", "follow.agent-act", "follow.overseer-status",
  "follow.overseer-start", "follow.overseer-ask", "follow.attachment-image", "follow.image-support",
  "follow.context-ask", "follow.context-list", "follow.question-action", "follow.catch-up-deck",
  "follow.wait-for-checks", "follow.note-question", "follow.context-reply", "follow.rank-status", "follow.rank-now",
  "follow.overseer-act", "follow.overseer-restart", "follow.agent-settings", "follow.set-agent-setting",
  "follow.set-wait", "follow.set-outside-runs", "follow.onboarding", "follow.set-onboarding",
  "follow.onboarding-checks", "follow.pr-stats", "follow.pr-stats-settings", "follow.set-pr-stats",
  "follow.pr-workflow", "follow.set-pr-workflow", "follow.release-notes", "follow.whats-new-seen", "follow.updates",
  "follow.set-updates", "follow.install-update", "follow.client-time-zone", "follow.retry-move",
  "follow.dismiss-update-notice", "follow.report-issue-targets", "follow.report-issue-send",
  "follow.report-issue-link", "follow.dispatch-sources", "follow.dispatch-preview", "follow.dispatch",
  "follow.dispatch-records", "follow.dispatch-undo", "follow.dispatch-actions", "follow.set-dispatch-actions",
  "follow.dispatch-settings", "follow.set-dispatch-settings", "follow.linear-queue", "follow.sweep-queue",
  "follow.brief-settings", "follow.set-brief-settings", "follow.brief-plan", "follow.set-brief-plan",
  "follow.brief-sources", "follow.set-brief-sources", "follow.brief-chat-search", "follow.compass",
  "follow.compass-find", "follow.set-compass", "follow.read-compass", "follow.compass-note", "follow.why-suggested",
  "follow.created-items",
];
