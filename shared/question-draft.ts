/**
 * An answer in progress (`an-answer-in-progress-is-never-lost`, AGENTS.md invariant 205): what the developer picked
 * and typed on a question before Send. One draft per question, keyed by workspace and question id, read by every
 * surface that draws the question (the chat's card, the workspace view's Needs you, Home's pane, the pill, Catch up,
 * phones), so the same question shows the same pick and words everywhere and nothing goes when a surface remounts.
 *
 * `words` is the one text field (`what-you-typed-is-what-gets-sent`): Something else's answer or a lettered pick's
 * note, read through `answerDraft` (shared/questions.ts). Pure: the store lives in client/question-draft.ts.
 */
import { isOutsideId } from "./outside-run";

export type QuestionDraft = {
  /** The picked letter, Something else, or null. */
  choice: string | null;
  words: string;
  /** The note field is open on a lettered pick (Add note). */
  noteOpen: boolean;
  /** When the developer last changed it (ms): the newer of two copies wins. */
  at: number;
};

/** Words are capped like the field (maxLength). */
export const DRAFT_WORDS_MAX = 2000;
/** Drafts kept on a device; the oldest go first. */
export const DRAFTS_KEPT = 100;
/**
 * A draft nobody touched for this long is dropped: its question was answered, withdrawn or removed somewhere no surface
 * of this device saw (surfaces that see a closed question drop its draft at once), so storage never grows.
 */
export const DRAFT_MAX_AGE_MS = 14 * 24 * 60 * 60 * 1000;
export const draftExpired = (d: Pick<QuestionDraft, "at">, now: number) => now - d.at > DRAFT_MAX_AGE_MS;

/**
 * What the client keys a question's answer by: its draft, its answer in flight, that answer's unsent images and its
 * "Not sent" line. An outside run's id comes round again ("Progress Q1" asked anew), so its key names the ask too, and
 * nothing kept for an earlier ask fills a later one's card. Follow-up's own id is used once.
 */
export const answerKeyId = (q: { id: string; askedAt: string }) => isOutsideId(q.id) ? `${q.id}|${q.askedAt}` : q.id;
/** Q numbers repeat across workspaces, so the workspace is part of the key: Q12 here never fills Q12 there. */
export const questionDraftKey = (workspaceId: string, questionId: string) => `q:${workspaceId}:${questionId}`;
/**
 * A brief's decision with no tracked question behind it (the chat card's brief-only decisions), scoped by the brief's
 * workspace, else its agent, like a question's: ids that repeat elsewhere never share a draft.
 */
export const decisionDraftKey = (scope: string, briefId: string, decisionId: string) => `b:${scope}:${briefId}:${decisionId}`;

/** A draft that holds nothing is no draft: it is forgotten rather than kept. */
export const emptyDraft = (d: Pick<QuestionDraft, "choice" | "words" | "noteOpen"> | null | undefined) => !d || (!d.choice && !d.words && !d.noteOpen);

/** A change to a draft; the time is the caller's clock. */
export function patchDraft(prev: QuestionDraft | undefined, patch: Partial<Omit<QuestionDraft, "at">>, at: number): QuestionDraft {
  const next = { choice: prev?.choice ?? null, words: prev?.words ?? "", noteOpen: prev?.noteOpen ?? false, ...patch, at };
  return { ...next, words: next.words.slice(0, DRAFT_WORDS_MAX) };
}

/** What a question's form starts from when nothing is drafted: a failed send's payload, else the recorded answer. */
export function seedDraft(seed: { choice?: string | null; words?: string | null } | null | undefined): Pick<QuestionDraft, "choice" | "words"> {
  return { choice: seed?.choice ?? null, words: seed?.words ?? "" };
}

/** Parses a kept draft (localStorage); anything malformed is no draft. */
export function readDraft(raw: unknown): QuestionDraft | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const r = raw as Record<string, unknown>;
  if (r.choice !== null && typeof r.choice !== "string") return undefined;
  if (typeof r.words !== "string" || typeof r.at !== "number") return undefined;
  return { choice: r.choice as string | null, words: r.words.slice(0, DRAFT_WORDS_MAX), noteOpen: r.noteOpen === true, at: r.at };
}
