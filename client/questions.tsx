// The question dialog and its answer form. The layout of options with a recommendation, the
import { LinkWorkspaceProvider } from "./open-link";
import { clearDraft, useDraft } from "./question-draft";
import { questionDraftKey, seedDraft } from "../shared/question-draft";
// "what the agent does meanwhile" line and Copy are adapted from Progress
// (@stevecastaneda/paseo-progress, MIT, © 2026 Steve Castaneda); see THIRD_PARTY_NOTICES.md.
import { allQuestions, answerTextOf } from "../shared/outside-run";
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Platform, View, type ViewStyle } from "react-native";
import { Pressable, Text, copyable } from "./text";
import { useRpc } from "@getpaseo/plugin/client";
import { Icon, Modal, ScrollView, copyText, useToast } from "@getpaseo/plugin/client/ui";
import { keepPreviousData, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { activityRpc, answerQuestionRpc } from "../shared/contracts";
import { AttachImageButton, ImageField, PICKER_ON, useImageAttachments } from "./image-attach";
import type { Workspace } from "../shared/model";
import type { ListQuestion, ListWorkspace } from "../shared/list";
import { OTHER, OTHER_LABEL, closedLine, isDismissed, answerDraft, answerHeading, answerLabel, answerStatus, answerHasActions, resendTitle, isOpen, isOther, isDoneOnly, questionState, questionText, TASK_DONE, type Question } from "../shared/questions";
import { ago } from "../shared/attention";
import { RETRYING_DETAIL, deliveryStatus, receiptNote } from "../shared/queue";
import { mootNote, sentence } from "../shared/errors";
import { type ActivityTone } from "../shared/activity";
import { activityPage, type ActivityTab } from "../shared/history";
import { PAGE, pageInfo } from "../shared/paged";
import { Pager } from "./paged-list";
import { Button, Card, CardRow, Chip, FoldRow, IconButton, SubmitScope, errorText, focusRing, text, type Theme } from "./kit";
import { Spinner } from "./motion";
import { DictationField, useCaret, type FieldPad } from "./dictation";
import { NoteLink } from "./brief";
import { QuestionContextBlock } from "./question-context";
import { MoreContextButton } from "./more-context";
import { PRIMARY_FORM } from "./dock";
import { mergedColor, tint, withAlpha, type Colors } from "./theme";
import { activityKey, overviewKey, workspaceKey } from "./keys";
import { RichText } from "./rich-text";
import { notice, openQuestion, runAction } from "./toasts";
import { DismissX, useDismiss } from "./dismiss";
import { putInChatOrCopy } from "../shared/put-in-chat";
import { useChatComposer } from "./put-in-chat";
import { Marked, NoMatchRow, useSectionSearch } from "./section-search";
import { questionStatus } from "../shared/section-search";
import { answerImagesKey, clearPendingAnswer, confirmPendingAnswer, failPendingAnswer, markSentHere, pendingKey, retryPendingAnswer, setPendingAnswer, usePendingAnswer, usePendingAnswers, type PendingAnswer } from "./pending-answers";
import { inFlight } from "../shared/optimistic-answers";
import { Field } from "./field";

const who = (w: Pick<ListWorkspace, "mainAgentId">, agentId: string | null) => !agentId || agentId === w.mainAgentId ? "the agent" : "a root session";

/**
 * What the agent is doing while the question is open, in the developer's terms. `pending` is required, so every
 * surface that describes a question also says when the developer's answer didn't reach Paseo, or is on its way;
 * pass null only where the surface shows that itself (QuestionBody's Not sent · Retry line).
 */
export function meanwhile(w: ListWorkspace, q: ListQuestion, pending: PendingAnswer | null | undefined): { icon: string; color: (c: Colors) => string; text: string } {
  if (pending?.error) return { icon: "CircleAlert", color: c => c.statusDanger, text: `Your answer wasn't sent: ${sentence(pending.error)} Open it to retry; your words are kept.` };
  if (pending) return { icon: "Send", color: c => c.foregroundMuted, text: "Sending your answer…" };
  if (q.taskId && q.need === "action") return { icon: "Clock", color: c => c.foregroundMuted, text: "A task waits on this. The agent works on the rest meanwhile." };
  if (q.taskId && !q.options.length) return { icon: "Clock", color: c => c.foregroundMuted, text: "A task is blocked on this. The agent works on the rest." };
  switch (questionState(q)) {
    case "stopped": return { icon: "CirclePause", color: c => c.statusWarning, text: q.big ? `The agent stopped and waits for your answer. Big question: ${q.big}.` : "The agent stopped and waits for your answer." };
    case "building": return { icon: "Hammer", color: c => c.foregroundMuted, text: `The agent is building ${q.recommend} while you decide. Pick another option and it undoes that first.` };
    default: return q.big
      ? { icon: "Hand", color: c => c.statusWarning, text: `Big question: ${q.big}. The agent builds nothing this affects until you answer.` }
      : { icon: "Clock", color: c => c.foregroundMuted, text: "The agent holds what this affects and keeps working on the rest." };
  }
}

function deliveryLine(w: ListWorkspace, q: ListQuestion, now: number): { icon: string; tone: "success" | "warning" | "muted" | "spinner"; text: string } | null {
  const d = q.answer?.delivery;
  if (!d) return null;
  switch (d.state) {
    // Paseo 0.17.2+'s receipt: held until the agent's turn ends (muted, a clock), or a turn stopped to take it.
    case "sent": {
      const note = receiptNote(d.receipt);
      const held = d.receipt?.deliveryStatus === "queued";
      return { icon: held ? "Clock" : "CircleCheck", tone: held ? "muted" : "success", text: `Sent to ${who(w, d.to)} ${ago(d.at, now)}${note ? `. ${note}` : ""}` };
    }
    // The queue's states read one way everywhere (shared/queue.ts deliveryStatus).
    case "sending": case "queued": case "retrying": case "failed": case "cancelled": {
      const s = deliveryStatus({ state: d.state, reason: d.reason, nextAt: d.nextAt });
      return { icon: s.tone === "spinner" ? "" : d.state === "queued" ? "Clock" : d.state === "retrying" ? "RotateCcw" : d.state === "cancelled" ? "CircleSlash" : "TriangleAlert", tone: s.tone === "danger" ? "warning" : s.tone, text: s.detail };
    }
    case "unconfirmed": return { icon: "RotateCcw", tone: "muted", text: RETRYING_DETAIL };
    case "copied": return { icon: "Copy", tone: "muted", text: `Copied ${ago(d.at, now)}. Paste it into the agent's chat, or send it from here.` };
    case "signed-off": return { icon: "Check", tone: "muted", text: `You signed it off ${ago(d.at, now)}; Follow-up didn't see it in the chat.` };
    case "in-chat": return { icon: "MessageSquareText", tone: "muted", text: `Put in ${who(w, d.to)}'s chat ${ago(d.at, now)}. Send it there, or send it from here.` };
    case "recorded": return { icon: "MessageSquare", tone: "muted", text: `You answered in chat; the agent recorded it ${ago(d.at, now)}.` };
  }
}

/**
 * One option of the question block (`one-question-block`, invariant 206): its letter in a small badge (the letter is
 * also the key that picks it), the label, Recommended, and the consequence on one line until picked. Picked, the badge
 * fills, the consequence reads in full and `children` (the note, or Something else's answer) opens inside the card, so
 * the block has one text field and it sits where the choice is. Setup's Updates choice uses it with no letter.
 */
export function OptionCard({ theme, letter, label, consequence, recommended, selected, disabled, onPress, compact, dense = false, own = false, clamp, ring = false, children }: { theme: Theme; letter?: string; own?: boolean;
  /** A keyboard focus ring (the new view, where Enter moves focus to the first option). */ ring?: boolean;
  /** Lines of the consequence while not picked (an option: 2, so a narrow panel or a phone still shows what sets it apart); picked, it reads in full. */ clamp?: number; label: string; consequence?: string; recommended: boolean; selected: boolean; disabled: boolean; onPress: () => void; compact: boolean; dense?: boolean;
  /** Opens inside the card while it is picked: the note on a letter, the answer on Something else. */
  children?: ReactNode }) {
  const c = theme.colors; const t = text(c);
  const badge = 20;
  return <View style={{ borderRadius: 8, borderWidth: 1, borderColor: selected ? c.accent : c.border, backgroundColor: selected ? withAlpha(c.accent, 0.08) : "transparent", overflow: "hidden" }}>
    <Pressable accessibilityRole="radio" aria-checked={selected} accessibilityState={{ checked: selected, disabled }} accessibilityLabel={`${letter ? `${letter}. ` : ""}${label}${recommended ? ". Recommended" : ""}${consequence ? `. ${consequence}` : ""}`}
      disabled={disabled} onPress={onPress}
      style={state => ({ flexDirection: "row", gap: 10, paddingHorizontal: dense ? 8 : 10, paddingVertical: compact ? 11 : dense ? 6 : 8, minHeight: compact ? 44 : undefined,
        backgroundColor: selected ? "transparent" : state.pressed ? c.surface2 : (state as { hovered?: boolean }).hovered && !disabled ? c.surface1 : "transparent",
        ...(ring ? focusRing((state as { focused?: boolean }).focused, c) : null) })}>
      {(letter || own) && <View style={{ width: badge, height: badge, borderRadius: 5, alignItems: "center", justifyContent: "center", borderWidth: 1,
        borderColor: selected ? c.accent : c.border, backgroundColor: selected ? c.accent : c.surface1 }}>
        {own ? <Icon name="PenLine" size={11} color={selected ? c.accentForeground : c.foregroundMuted} />
          : <Text style={{ color: selected ? c.accentForeground : c.foreground, fontSize: 11, lineHeight: 14, fontWeight: "700", fontVariant: ["tabular-nums"] }}>{letter}</Text>}
      </View>}
      <View style={{ flex: 1, minWidth: 0, gap: 1, paddingTop: 1 }}>
        <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", columnGap: 8, rowGap: 2 }}>
          <RichText linkColor={c.foreground} style={t.label}>{label}</RichText>
          {recommended && <Text style={[t.small, { fontWeight: "600" }]}>Recommended</Text>}
        </View>
        {!!consequence && <RichText selectable={copyable} linkColor={c.foreground} numberOfLines={selected ? undefined : clamp ?? (letter || own ? 2 : undefined)} style={t.meta}>{consequence}</RichText>}
      </View>
    </Pressable>
    {selected && children ? <View style={{ paddingHorizontal: dense ? 8 : 10, paddingBottom: dense ? 8 : 10 }}>{children}</View> : null}
  </View>;
}

/**
 * The narrow reader's answer foot: on the web it sticks to the bottom of the scrolling column (position: sticky, which
 * react-native-web passes through), with the column's own surface behind it and a hairline above. Native draws it in
 * place: the wide tiers only occur on the web and tablets, where it reads as the end of the question.
 */
const pinnedFoot = (c: Colors) => ({ position: "sticky", bottom: 0, zIndex: 2, backgroundColor: c.surface0, paddingTop: 10, paddingBottom: 12, marginBottom: -12, borderTopWidth: 1, borderTopColor: c.border } as unknown as ViewStyle);

const inputStyle = (c: Colors, compact: boolean, lines: number) => ({ minHeight: compact ? 44 : 18 * lines + 16, paddingHorizontal: 10, paddingVertical: 8, borderRadius: 6, borderWidth: 1, borderColor: c.border, color: c.foreground, backgroundColor: c.surface1, fontSize: 13, lineHeight: 18, textAlignVertical: "top" as const });
/** An empty, unfocused note: one line of placeholder, no box (one-question-block). */
const QUIET_NOTE = { minHeight: 0, maxHeight: 22, borderWidth: 0, paddingVertical: 0, paddingHorizontal: 0, backgroundColor: "transparent" } as const;
/** The actions row width (px) from which Done shows its ⌘↵ hint (one-done-button). */
const DONE_HINT_MIN_WIDTH = 400;

/** A sendable answer, handed to a surface that also offers Send outside the form (Catch up's move bar). */
export type SendReady = { send: () => void; busy: boolean };

/**
 * One question with its answer form. Send records the answer and messages the asking agent straight
 * away; Copy records it and puts a reply on the clipboard instead. The one answer flow every question surface draws
 * (the dialog, Needs you on Home and in the panel, the pill, phones): what its field means comes from answerDraft
 * (`one-answer-flow-for-every-question`), never from the surface.
 */
/**
 * What the agent does meanwhile, said only when it isn't the usual (one-question-block, invariant 206): it stopped for
 * this question, it builds its recommendation while you decide, or the question is big. The usual case, holding what
 * the answer affects and working on the rest, says nothing.
 */
export function blockState(q: ListQuestion, { stoppedSaid = false } = {}): { icon: string; color: (c: Colors) => string; text: string } | null {
  switch (questionState(q)) {
    case "stopped": if (stoppedSaid) return q.big ? { icon: "Hand", color: c => c.statusWarning, text: `Big question: ${q.big}.` } : null;
      return { icon: "CirclePause", color: c => c.statusWarning, text: q.big ? `The agent stopped until you answer. Big question: ${q.big}.` : "The agent stopped until you answer." };
    case "building": return { icon: "Hammer", color: c => c.foregroundMuted, text: `The agent builds ${q.recommend} meanwhile; another pick undoes it.` };
    default: return q.big ? { icon: "Hand", color: c => c.statusWarning, text: `Big question: ${q.big}. The agent builds nothing this affects until you answer.` } : null;
  }
}
export function StateLine({ state, theme }: { state: NonNullable<ReturnType<typeof blockState>>; theme: Theme }) {
  const c = theme.colors; const t = text(c);
  return <View style={{ flexDirection: "row", gap: 6 }}>
    <View style={{ paddingTop: 2 }}><Icon name={state.icon} size={12} color={state.color(c)} /></View>
    <Text style={[t.small, { flex: 1, color: state.color(c) }]}>{state.text}</Text>
  </View>;
}

/** A disabled button that still says why: the reason as the desktop hover title, and a press on it shows it. */
function WhyDisabled({ why, onWhy, grow, children }: { why: string | null; onWhy: () => void; grow?: boolean; children: ReactNode }) {
  const ref = useRef<View>(null);
  useEffect(() => { if (Platform.OS === "web") (ref.current as unknown as { setAttribute?: (k: string, v: string) => void; removeAttribute?: (k: string) => void } | null)?.[why ? "setAttribute" : "removeAttribute"]?.("title", why ?? ""); }, [why]);
  if (!why) return <View ref={ref} style={grow ? { flexGrow: 1 } : undefined}>{children}</View>;
  return <Pressable ref={ref as never} accessible={false} onPress={onWhy} style={grow ? { flexGrow: 1 } : undefined}><View pointerEvents="none">{children}</View></Pressable>;
}

/** The DOM id of a card's Not sent line, so a failure toast can tell whether the card already says it. */
const notSentId = (workspaceId: string, questionId: string) => `fu-not-sent-${workspaceId}-${questionId}`;

export function QuestionBody(props: Parameters<typeof QuestionBodyBody>[0]) {
  return <LinkWorkspaceProvider workspaceId={props.workspace.id}><QuestionBodyBody {...props} /></LinkWorkspaceProvider>;
}
function QuestionBodyBody({ workspace: w, question: q, theme, compact, now = Date.now(), dense = false, bodyMaxHeight, openAgent, onAnswered, onDetails, onClose, inline = false, onSendReady, dictate = false, moreContext = true, dismissAt = inline ? "host" : "top", afterAsk, split = false, footSticky = false, footExtra }: {
  /**
   * The new view's wide reader (client/view-r.tsx, invariant 223): two columns. The question, its context and More context on the left (they scroll
   * with the reader); the options, the field and Send on the right, sticky, so every option and Send are on the first
   * screen beside the text.
   */
  split?: boolean;
  /** The new view's narrow reader: stick to the bottom of the scrolling reader, with `footExtra` beside them. */
  footSticky?: boolean;
  footExtra?: ReactNode;
  /** What the host card says about the ask (the brief's context, what the agent does meanwhile), right under the ask: the ask reads first on every surface. */
  afterAsk?: ReactNode;
  workspace: ListWorkspace; question: ListQuestion; theme: Theme; compact: boolean; now?: number; dense?: boolean; bodyMaxHeight?: number; openAgent?: (agentId: string) => void; onAnswered?: () => void; onDetails?: () => void;
  /** Inside the Needs you block: its header says the title and when it was asked, its footer what the agent does meanwhile. */
  inline?: boolean;
  /**
   * Where the card's small x sits (dismissing-anything-in-needs-you-sends-the-agent-nothing): "top", the body's top
   * right; "host", in the header of whatever draws this body (the Needs you block, the pill, Catch up), next to its age;
   * "foot", at the end of the "Asked … by" line, for the dialog, whose header's top right is its own close.
   */
  dismissAt?: "top" | "host" | "foot";
  /** The dialog's close: Send and Copy close it at once and report the outcome as a toast. */
  onClose?: () => void;
  /**
   * Catch up's move bar: told whenever this answer becomes sendable (or stops being), with this form's own Send, so a
   * Send outside the card runs exactly this flow (`one-answer-flow-for-every-question`), never a copy of it.
   */
  onSendReady?: (send: SendReady | null) => void;
  /** Catch up: a mic beside the field (DictationField), when the host has Paseo's dictation. */
  dictate?: boolean;
  /**
   * More context on the question (more-context-is-the-same-on-every-surface). Catch up passes false: its move bar has
   * the same More context, and its card shows the answer.
   */
  moreContext?: boolean;
}) {
  const c = theme.colors; const t = text(c);
  const toast = useToast(); const cache = useQueryClient();
  const answerRpc = useRpc(answerQuestionRpc);
  const open = isOpen(q);
  // Paseo 0.16: the asking agent's composer, for Put in chat. Null on 0.15, or when the app doesn't know that agent.
  const asker = q.askedBy ?? w.mainAgentId ?? null;
  const composer = useChatComposer(open || q.answer?.delivery.state === "in-chat" ? asker : null);
  // Pasted images (every-agent-field-takes-images) ride the answer's message to the asking agent, on Send only.
  // A failed send keeps them under the answer's key (pending-answers), so the card's Retry sends them again.
  const img = useImageAttachments({ target: asker ? { kind: "agent", agentId: asker } : { kind: "workspace", workspaceId: w.id }, keep: answerImagesKey(w.id, q.id), draft: questionDraftKey(w.id, q.id) });
  // An answer that didn't reach the server comes back filled in ("Not sent · Retry"), so nothing typed is lost: the pick,
  // the words (a lettered pick's words open as its note, answerDraft) and, through the kept key above, the images.
  // Answered or withdrawn elsewhere meanwhile, the stores settle the entry from the server's copy (settlePendingAnswers):
  // this card reads the overlaid question (answering-is-optimistic), so it can't tell an in-flight answer from a landed one.
  const pending = usePendingAnswer(w.id, q.id);
  const unsent = open && pending?.error ? pending : undefined;
  // an-answer-in-progress-is-never-lost: the pick, the words and the open note live in the one draft store, keyed by the
  // question (client/question-draft.ts), so every surface showing this question shows the same draft and a remount, a
  // closed and reopened panel or a reload finds it. Nothing drafted: a failed send's payload, else the recorded answer.
  const draftKey = questionDraftKey(w.id, q.id);
  const [kept, setKept] = useDraft(draftKey);
  const seed = seedDraft(unsent ?? q.answer);
  const choice = open && kept ? kept.choice : seed.choice;
  const words = open && kept ? kept.words : seed.words;
  const noteOpen = open && !!kept?.noteOpen;
  // A change starts from what is on screen (a seeded Retry included), so the first keystroke keeps the rest of it.
  const base = { choice, words, noteOpen };
  const setChoice = (next: string | null) => setKept({ ...base, choice: next });
  const setWords = (next: string | ((prev: string) => string)) => setKept({ ...base, words: typeof next === "function" ? next(words) : next });
  const setNoteOpen = (next: boolean) => setKept({ ...base, noteOpen: next });
  // Answered, withdrawn or removed (here or anywhere): its draft goes, so nothing is kept for a question that's done.
  useEffect(() => { if (!open && !pending) clearDraft(draftKey); }, [open, !!pending, draftKey]);
  // The pill's scrolling body: track whether more sits below the fold, so it can say so.
  const [scroll, setScroll] = useState({ content: 0, view: 0, offset: 0 });
  const more = scroll.content - scroll.view - scroll.offset > 4;
  const refresh = () => { void cache.invalidateQueries({ queryKey: workspaceKey(w.id) }); void cache.invalidateQueries({ queryKey: overviewKey }); };
  const free = !q.options.length;
  // The field is shown only once its role is known: Something else (the answer, so Send waits for words) or Add note
  // on a lettered pick. One rule for every surface (shared/questions.ts answerDraft).
  // one-question-block: a picked letter's note field opens inside its card at once (optional, one field on screen).
  const noteShown = noteOpen || open && !!choice && !isOther(choice) && !isDoneOnly(q);
  const draft = answerDraft(q, { choice, words, noteOpen: noteShown });
  const caret = useCaret();
  const other = draft.own;
  const answer = draft.answer;
  // What Send sends with the answer: Something else's words or a pick's note, from the draft (what-you-typed-is-what-gets-sent).
  const sentWords = draft.words;
  // one-done-button: an action card is answered by Done itself; the options and Send appear only for Reply instead.
  const doneOnly = open && isDoneOnly(q) && !other;
  // Done keeps its ⌘↵ hint where the row fits Done, the hint, Add note and Reply instead on one line (Home's pane);
  // the narrow panel drops the hint so Reply instead doesn't wrap. Ctrl+Enter sends Done either way.
  const [rowWidth, setRowWidth] = useState(0);
  const done = () => quick("send", { choice: TASK_DONE.letter, words: choice === TASK_DONE.letter ? sentWords : undefined });
  const run = useMutation({
    mutationFn: async (action: "send" | "copy" | "resend") => {
      if (action === "copy") await copyText(answerTextOf(q, q.answer?.choice ?? answer!, q.answer?.words ?? sentWords) ?? "");
      return answerRpc({ workspaceId: w.id, questionId: q.id, choice: q.answer?.choice ?? answer!, words: q.answer?.words ?? sentWords, action });
    },
    onSuccess: (result, action) => {
      const d = result.question.answer?.delivery;
      if (action === "copy") toast.show(`Copied the ${q.id} answer. Paste it into the agent's chat.`, { variant: "success" });
      else if (d?.state === "sent") toast.show(`Sent your ${q.id} answer to the agent`, { variant: "success" });
      else if (d?.state === "failed" || d?.state === "cancelled") toast.show(deliveryStatus({ state: d.state, reason: d.reason }).detail, { variant: "warning" });
      else toast.show(`Answer saved. Follow-up delivers it and retries on its own.`, { variant: "info" });
      refresh();
    },
    onError: error => { toast.error(errorText(error)); refresh(); },
  });
  /**
   * Send (or Copy) from an open question closes the dialog or moves the pill on at once; the server call runs in
   * the background and its outcome is a toast. The answer is kept in pending-answers until the server has it.
   */
  /**
   * Put in chat: the answer goes into the asking agent's composer (put-in-chat-never-rewrites-a-draft) and is recorded
   * as in-chat once it is there. When the composer can't be reached nothing was inserted, so it falls back to Copy.
   */
  const putIn = () => {
    if (!answer || !composer) return;
    const message = answerTextOf(q, answer, sentWords);
    if (!message) return;
    onClose?.();
    void putInChatOrCopy(composer, message, {
      inChat: () => quick("chat"),
      copy: () => { toast.show("Couldn't open the agent's chat, so your answer was copied instead.", { variant: "info" }); quick("copy"); },
    });
  };
  const quick = (action: "send" | "copy" | "chat", pick?: { choice: string; words?: string }) => {
    const chosen = pick?.choice ?? answer; const said = pick ? pick.words : sentWords;
    if (!chosen) return;
    const images = action === "send" ? img.uploads() : undefined;
    const input = { workspaceId: w.id, questionId: q.id, choice: chosen, words: said, action, ...(images ? { images } : {}) };
    if (action === "copy") void copyText(answerTextOf(q, chosen, said) ?? "").catch(() => undefined);
    // answering-is-optimistic: from this line the question reads as answered on every surface (the stores overlay the
    // entry, shared/optimistic-answers.ts), so it leaves Needs you and every count before the server replies. The entry
    // keeps exactly what was sent, so a failure brings the card back as it was and Retry sends it again.
    setPendingAnswer(w.id, q.id, { choice: chosen, words: said, images, action });
    // From here the pending answer holds what was sent (Retry brings it back): the draft goes.
    clearDraft(draftKey);
    markSentHere(w.id, q.id);
    const agent = who(w, q.askedBy);
    void runAction({
      label: `Answer to ${q.id}`, toast,
      // The toast's Retry runs this again: the answer is in flight (hidden) again until the server replies.
      run: () => { retryPendingAnswer(w.id, q.id); markSentHere(w.id, q.id); return answerRpc(input); },
      success: result => {
        const d = result.question.answer?.delivery;
        if (action === "copy") return { message: `Copied the ${q.id} answer. Paste it into the agent's chat.` };
        if (action === "chat") return { message: `Your ${q.id} answer is in ${agent}'s chat. Send it there.` };
        if (d?.state === "sent") return { message: `Sent to ${agent}` };
        if (d?.state === "failed" || d?.state === "cancelled") return { tone: "warning", message: deliveryStatus({ state: d.state, reason: d.reason }).detail };
        // Recorded and queued: Follow-up sends it within seconds and retries on its own.
        return { message: `Sending to ${agent}` };
      },
      // Confirmed: kept overlaid until this client's copy shows the recorded answer, so the card never flickers back.
      onSuccess: () => { confirmPendingAnswer(w.id, q.id); img.clear(); refresh(); },
      onError: error => { failPendingAnswer(w.id, q.id, errorText(error)); refresh(); },
      // Answered or withdrawn elsewhere first: nothing to retry. Drop the unsent copy; the card shows the recorded answer.
      reconcile: e => { clearPendingAnswer(w.id, q.id); refresh(); notice(mootNote(e, free || isOther(answer)), toast); },
      // Short, so a phone's toast shows it whole beside Retry and Open; the card says why.
      failure: `${q.id} not sent`, open: () => openQuestion(w.id, q.id),
      // The card that says it (Not sent · Retry) is on screen: no toast over it repeating the same thing.
      shownBy: notSentId(w.id, q.id),
    });
    onClose?.(); onAnswered?.();
  };
  /**
   * Dismiss (dismissing-anything-in-needs-you-sends-the-agent-nothing): the question no longer matters. It closes and
   * leaves Needs you; nothing goes to the agent. Undo in the toast reopens it. The card moves on as after an answer.
   */
  const dismissAny = useDismiss();
  const dismissX = open && dismissAt !== "host" ? <QuestionDismissX workspaceId={w.id} questionId={q.id} theme={theme} compact={compact} disabled={run.isPending} onDismissed={() => { onClose?.(); onAnswered?.(); }} dismiss={dismissAny} /> : null;
  // The footer's Send calls the latest quick through a ref, so it never sends a stale choice or words.
  // On an action card the form's Send is Done (one-done-button), wherever it is pressed from.
  const quickRef = useRef(quick); quickRef.current = doneOnly ? (action: "send" | "copy" | "chat") => action === "send" ? done() : quick(action) : quick;
  const sendable = open && (!!answer || doneOnly) && !img.blocked;
  useEffect(() => { onSendReady?.(sendable ? { send: () => quickRef.current("send"), busy: run.isPending } : null); }, [sendable, run.isPending]);
  useEffect(() => () => onSendReady?.(null), []);
  // What the agent does meanwhile, only when it isn't the usual "keeps working on the rest" (one-question-block).
  const state = open && !inline ? blockState(q) : null;
  const [asking, setAsking] = useState(false);
  const [noteFocus, setNoteFocus] = useState(false);
  const [more2, setMore2] = useState(false);
  const shown = useMemo(() => questionText(q.question, q.links ?? []), [q.question, q.links]);
  // A disabled Send says why when hovered (desktop) or pressed (one-question-block): no hint line under the buttons.
  const sendWhy = !open || doneOnly ? null : img.blocked ? img.blocked : !answer ? other ? "Write your answer first, then Send." : "Pick an option first, then Send." : null;
  const delivery = deliveryLine(w, q, now);
  const heading = answerHeading(q);
  const deliveryColor = delivery?.tone === "success" ? c.statusSuccess : delivery?.tone === "warning" ? c.statusWarning : c.foregroundMuted;
  // Cmd+Enter (and Enter outside the answer field) does what Send does, only when Send is enabled.
  const submittable = !run.isPending && !img.blocked && (open ? !!answer || doneOnly : q.answer?.delivery.state === "copied" || q.answer?.delivery.state === "in-chat");
  // In the pill popover the answer field and actions stay pinned below a scrolling body.
  const pinned = dense && !!bodyMaxHeight;
  // The one text field (what-you-typed-is-what-gets-sent): inside Something else's card, inside the picked letter's card
  // as its optional note, or on its own for a question with no options. Add image is an icon inside it.
  // Re-keyed by role, so the field that opens on Something else takes the caret; typing never re-keys it.
  const input = draft.field && (() => {
    // A pick's optional note is one quiet line (its placeholder, no box) until it has words, an image or the caret, so a
    // pick adds no height for a note nobody writes.
    const quiet = draft.field === "note" && !words && !noteFocus && !img.images.length && !dictate;
    const field = (pad: FieldPad) => <Field key={draft.field} accessibilityLabel={draft.label} placeholder={draft.placeholder} placeholderTextColor={c.foregroundMuted}
      multiline value={words} editable={!run.isPending} onChangeText={setWords} onSelectionChange={caret.onSelectionChange} maxLength={2000} autoFocus={!free && other}
      onFocus={() => setNoteFocus(true)} onBlur={() => setNoteFocus(false)} numberOfLines={quiet ? 1 : undefined}
      style={[inputStyle(c, compact, draft.field === "note" ? 1 : dense ? 2 : 3), { paddingRight: PICKER_ON ? 34 : 10 }, pad, quiet ? QUIET_NOTE : null]} />;
    // Dictated words land in this same field's words (what-you-typed-is-what-gets-sent), at the caret, never sent.
    return <ImageField model={img} theme={theme} compact={compact} attach="inline">
      <View>
        {dictate ? <DictationField key={draft.field} theme={theme} compact={compact} keyHint field={field} disabled={run.isPending}
          onText={said => setWords(prev => caret.insert(prev, said, 2000))} /> : field(null)}
        {!quiet && <View style={{ position: "absolute", right: 4, bottom: 4 }}><AttachImageButton model={img} theme={theme} compact={compact} /></View>}
      </View>
    </ImageField>;
  })();
  // Split (the new view's wide reader): the form stands beside the text (see the twoCols return below).
  const twoCols = !!split && open && !dense;
  const options = !!q.options.length && !doneOnly && <View accessibilityRole="radiogroup" accessibilityLabel={`Options for ${q.id}`} style={{ gap: dense ? 4 : 6 }}>
    {q.options.map(o => <OptionCard key={o.letter} theme={theme} compact={compact} dense={dense || twoCols} ring={split || footSticky} letter={o.letter} label={o.label} consequence={o.consequence} recommended={q.recommend === o.letter}
      selected={(open ? choice : q.answer?.choice) === o.letter} disabled={!open || run.isPending} onPress={() => setChoice(o.letter)}>{open && draft.field === "note" ? input : null}</OptionCard>)}
    {/* Built in on every question with options, after the agent's own: the developer's own answer, written in place. */}
    {(open || isOther(q.answer?.choice)) && <OptionCard theme={theme} compact={compact} dense={dense || twoCols} ring={split || footSticky} own label={OTHER_LABEL} recommended={false}
      selected={open ? other : isOther(q.answer?.choice)} disabled={!open || run.isPending} onPress={() => setChoice(OTHER)}>{open && draft.field === "answer" ? input : null}</OptionCard>}
  </View>;
  // Context comes before the options so the developer reads why before choosing.
  const body = <View style={{ gap: dense ? 10 : 14 }}>
    <View style={{ gap: 6 }}>
      {/* Inline: the block's header carries the title, so the question reads as body text under it. */}
      {(() => {
        const question = <RichText selectable style={[inline ? text(c, compact).body : [t.body, { fontSize: dense ? 13 : 15, lineHeight: dense ? 19 : 22 }], { flex: 1, minWidth: 0 }]}>{shown.text}</RichText>;
        return dismissX && dismissAt === "top" ? <View style={{ flexDirection: "row", alignItems: "flex-start", gap: 8 }}>{question}<View style={{ marginTop: -2, marginRight: -5 }}>{dismissX}</View></View> : question;
      })()}
      {/* Phones: who asked and when is meta under the question, not a footnote after the buttons. */}
      {compact && !dense && !inline && <Text style={t.small}>Asked {ago(q.askedAt, now)} by {who(w, q.askedBy)}{q.taskId && !q.options.length ? " (blocked task)" : ""}</Text>}
      {state && <StateLine state={state} theme={theme} />}
    </View>
    {afterAsk}
    {q.closed && <View style={{ flexDirection: "row", gap: 6 }}>
      <View style={{ paddingTop: 2 }}><Icon name={isDismissed(q) ? "X" : "MessageCircleOff"} size={12} color={c.foregroundMuted} /></View>
      <Text style={[t.meta, { flex: 1 }]}>{isDismissed(q) ? `${closedLine(q)} ${ago(q.closed.at, now)}. The agent wasn't messaged.` : `Withdrawn ${ago(q.closed.at, now)}: ${q.closed.reason}`}</Text>
    </View>}
    {/* The question's own context (its note, links, PR, task), then More context: one block on every surface that
        shows a question, the brief card in the chat included (one-answer-flow-for-every-question). */}
    <QuestionContextBlock workspace={w} question={q} theme={theme} compact={compact} dense={dense} inline={inline} open={open} moreContext={moreContext} openAgent={openAgent} asking={{ open: asking, setOpen: setAsking }} />
  </View>;
  // The answer as recorded and a send that failed, under the options.
  const after = <>
    {/* Not sent yet (copied, or in the agent's message box) never reads as answered: no check, no green. Only a
        delivered answer is green; queued, retrying or failed keeps the check but stays neutral (answerHeading). */}
    {heading && <View style={{ gap: 6, padding: 10, borderRadius: 8, backgroundColor: heading.delivered ? tint(c.statusSuccess, c) : c.surface1 }}>
      <View style={{ flexDirection: "row", gap: 6 }}>
        <View style={{ paddingTop: 2 }}><Icon name={heading.waiting ? "CircleDashed" : "CircleCheck"} size={13} color={heading.delivered ? c.statusSuccess : c.foregroundMuted} /></View>
        <RichText selectable style={[t.label, { flex: 1 }]}>{heading.text}</RichText>
      </View>
      {!!q.answer?.words && <RichText selectable style={[t.meta, { color: c.foreground, paddingLeft: 19 }]}>{q.answer.words}</RichText>}
      {delivery && <View style={{ flexDirection: "row", gap: 6, paddingLeft: 19 }}>
        {delivery.tone === "spinner" ? <View style={{ paddingTop: 2 }}><Spinner color={c.foregroundMuted} size={11} /></View> : <View style={{ paddingTop: 2 }}><Icon name={delivery.icon} size={11} color={deliveryColor} /></View>}
        <Text style={[t.meta, { flex: 1, color: deliveryColor }]}>{delivery.text}</Text>
      </View>}
    </View>}
    {unsent && <View nativeID={notSentId(w.id, q.id)} accessibilityRole="alert" style={{ flexDirection: "row", gap: 6 }}>
      <View style={{ paddingTop: 2 }}><Icon name="CircleAlert" size={12} color={c.statusDanger} /></View>
      <Text style={[t.meta, { flex: 1, color: c.statusDanger }]}>Not sent · {unsent.error}</Text>
      <Pressable accessibilityRole="button" accessibilityLabel={`Retry sending your ${q.id} answer`} hitSlop={6} disabled={!answer} onPress={() => quick("send")}>
        <Text style={[t.meta, { color: c.foreground, fontWeight: "600", textDecorationLine: "underline" }]}>Retry</Text>
      </Pressable>
    </View>}
  </>;
  const actions = (open || q.answer && answerHasActions(q.answer.delivery)) && <View style={{ gap: 6 }}>
    <View onLayout={doneOnly ? e => setRowWidth(e.nativeEvent.layout.width) : undefined} style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 8 }}>
      {doneOnly && <Button shortcut={rowWidth >= DONE_HINT_MIN_WIDTH} theme={theme} compact={compact} grow={compact} kind="primary" icon="Check" title="Done" accessibilityLabel={`Done: tell the agent you did ${q.id}`} accessibilityHint="Sends Done to the agent at once" disabled={run.isPending || !!img.blocked} onPress={done} />}
      {doneOnly && choice !== TASK_DONE.letter && <NoteLink icon="MessageSquarePlus" label="Add note" a11y={`Add a note for the agent, sent with Done on ${q.id}`} disabled={run.isPending} c={c} compact={compact}
        onPress={() => setKept({ ...base, choice: TASK_DONE.letter, noteOpen: true })} />}
      {doneOnly && <NoteLink icon="Reply" label="Reply instead" a11y={`Write a reply to ${q.id} instead of Done`} disabled={run.isPending} c={c} compact={compact} onPress={() => { setKept({ ...base, choice: OTHER, noteOpen: false }); }} />}
      {open && !doneOnly && <WhyDisabled why={sendWhy} onWhy={() => sendWhy && toast.show(sendWhy, { variant: "info" })} grow={compact}><Button shortcut theme={theme} compact={compact} grow={compact} kind="primary" icon="Send" title="Send to agent" accessibilityLabel={`Send your ${q.id} answer to the agent`} accessibilityHint={sendWhy ?? (compact ? `Puts your answer straight into the asking agent's chat, even mid-turn. Follow-up keeps it under ${q.id}.` : undefined)} disabled={!answer || run.isPending || !!img.blocked} onPress={() => quick("send")} /></WhyDisabled>}
      {/* More context and the quiet ways out (Put in chat, Copy) are icons at the row's end, never rows of their own. */}
      {open && !doneOnly && <View style={{ flex: 1 }} />}
      {open && !doneOnly && moreContext && <MoreContextButton workspace={w} question={q} theme={theme} compact={compact} open={asking} onOpen={() => setAsking(true)} />}
      {open && !doneOnly && <IconButton theme={theme} compact={compact} icon="Ellipsis" label={more2 ? "Fewer ways to answer" : "More ways to answer"} tooltip={!compact} onPress={() => setMore2(v => !v)} />}
      {(q.answer?.delivery.state === "copied" || q.answer?.delivery.state === "in-chat") && <Button shortcut theme={theme} compact={compact} kind="primary" icon="Send" title="Send to agent" accessibilityLabel={`Send your ${q.id} answer to the agent`} loading={run.isPending} onPress={() => run.mutate("send")} />}
      {q.answer && resendTitle(q.answer.delivery) && <Button theme={theme} compact={compact} kind={q.answer.delivery.state === "failed" ? "primary" : undefined} icon="RotateCcw" title={resendTitle(q.answer.delivery)!} accessibilityLabel={q.answer.delivery.state === "failed" ? `Send the ${q.id} answer again` : `Try sending the ${q.id} answer now`} loading={run.isPending} onPress={() => run.mutate("resend")} />}
      {q.answer && (q.answer.delivery.state === "failed" || q.answer.delivery.state === "cancelled") && <Button theme={theme} compact={compact} kind="ghost" icon="Copy" title="Copy" accessibilityLabel={`Copy the ${q.id} answer`} onPress={() => { void copyText(answerTextOf(q, q.answer!.choice, q.answer!.words) ?? "").then(() => toast.show("Copied", { variant: "success" }), () => toast.error("Couldn't copy here")); }} />}
      {q.answer?.delivery.state === "in-chat" && composer && <Button theme={theme} compact={compact} kind="ghost" icon="MessageSquareText" title="Open chat" accessibilityLabel={`Open the chat your ${q.id} answer is in`} onPress={() => { onClose?.(); void composer.focus().catch(() => undefined); }} />}
      {(q.answer?.delivery.state === "failed" || q.answer?.delivery.state === "unconfirmed") && openAgent && <Button theme={theme} compact={compact} kind="ghost" icon="MessageSquare" title="Open agent" onPress={() => openAgent(q.askedBy ?? w.mainAgentId)} />}
      {dense && onDetails && <IconButton theme={theme} compact={compact} icon="Maximize2" label={`Open ${q.id} with its links and full context`} onPress={onDetails} />}
    </View>
    {open && !doneOnly && more2 && <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
      {composer && <Button theme={theme} compact={compact} kind="ghost" icon="MessageSquareText" title="Put in chat" accessibilityLabel={`Put your ${q.id} answer in the agent's chat, to read over and send there`} disabled={!answer || run.isPending} onPress={putIn} />}
      <Button theme={theme} compact={compact} kind="ghost" icon="Copy" title="Copy" accessibilityLabel={`Copy your ${q.id} answer instead of sending it`} disabled={!answer || run.isPending} onPress={() => quick("copy")} />
    </View>}
  </View>;
  // In the pill popover the question scrolls and the answer field and actions stay put, so Send is never cut off.
  // The letter is the key (one-question-block): A-E picks that option while focus is in the block, outside its field.
  const onLetter = (letter: string) => { if (!open || doneOnly || run.isPending || !q.options.some(o => o.letter === letter)) return false; setChoice(letter); return true; };
  if (pinned) {
    const showInput = open && !!draft.field;
    return <SubmitScope message compact={compact} enabled={submittable} onLetter={onLetter} onSubmit={() => doneOnly ? done() : open ? quick("send") : run.mutate("send")} style={{ gap: 10 }}>
      <View>
        <ScrollView style={{ maxHeight: Math.max(96, bodyMaxHeight! - (showInput ? 62 : 0) - (open ? 40 * q.options.length : 0)), flexGrow: 0 }} contentContainerStyle={{ paddingRight: 2 }} scrollEventThrottle={32}
          onLayout={e => { const view = e.nativeEvent.layout.height; setScroll(s => ({ ...s, view })); }}
          onContentSizeChange={(_, content) => setScroll(s => ({ ...s, content }))}
          onScroll={e => { const offset = e.nativeEvent.contentOffset.y; setScroll(s => ({ ...s, offset })); }}>{body}</ScrollView>
        {more && <View accessibilityElementsHidden importantForAccessibility="no-hide-descendants" style={{ flexDirection: "row", alignItems: "center", gap: 4, paddingTop: 6 }}>
          <Icon name="ChevronDown" size={12} color={c.foregroundMuted} />
          <Text style={t.small}>More below</Text>
        </View>}
      </View>
      {/* The field with its Send: kept on screen together while typing (a-focused-field-and-its-send-stay-in-view). */}
      <View {...PRIMARY_FORM} style={{ gap: 10 }}>
        {options}
        {open && free && input}
        {after}
        {actions}
      </View>
    </SubmitScope>;
  }
  const askedLine = <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
    <Text style={[t.small, { flex: 1 }]}>Asked {ago(q.askedAt, now)} by {who(w, q.askedBy)}{q.taskId && !q.options.length ? " (blocked task)" : ""}</Text>
    {dismissAt === "foot" && dismissX}
  </View>;
  // The new view's wide reader: the question and its context on the left, the same form (options with the field in
  // place, the answer as recorded, Send) on the right, sticky.
  if (twoCols) return <SubmitScope message compact={compact} enabled={submittable} onLetter={onLetter} onSubmit={() => doneOnly ? done() : open ? quick("send") : run.mutate("send")} style={{ flexDirection: "row", alignItems: "flex-start", gap: 28 }}>
    <View style={{ flex: 1, minWidth: 0 }}>{body}</View>
    <View {...PRIMARY_FORM} style={[{ width: 400, flexShrink: 0, gap: 12 }, Platform.OS === "web" ? { position: "sticky", top: 0 } as unknown as ViewStyle : null]}>
      {options}
      {open && free && input}
      {after}
      {actions}
      {askedLine}
    </View>
  </SubmitScope>;
  return <SubmitScope message compact={compact} enabled={submittable} onLetter={onLetter} onSubmit={() => doneOnly ? done() : open ? quick("send") : run.mutate("send")} style={{ gap: dense ? 10 : 12 }}>
    {body}
    {/* The field with its Send: kept on screen together while typing (a-focused-field-and-its-send-stay-in-view). */}
    <View {...PRIMARY_FORM} style={[{ gap: dense ? 10 : 14 }, footSticky && open && Platform.OS === "web" ? pinnedFoot(c) : null]}>
      {options}
      {open && free && input}
      {after}
      {actions}
      {open && footExtra}
    </View>
    {!dense && !compact && !inline && askedLine}
  </SubmitScope>;
}

/** A question's x: closes it as dismissed (follow.dismiss with "question:Qn"), sends the agent nothing, Undo in the toast. */
export function QuestionDismissX({ workspaceId, questionId, theme, compact, disabled, onDismissed, dismiss }: { workspaceId: string; questionId: string; theme: Theme; compact: boolean; disabled?: boolean; onDismissed?: () => void; dismiss: ReturnType<typeof useDismiss> }) {
  return <DismissX theme={theme} compact={compact} label={`Remove ${questionId}`} disabled={disabled} onPress={() => dismiss({ workspaceId, key: `question:${questionId}` }, { onDismissed })} />;
}

/** The question dialog: a sheet on phones, a dialog on desktop. */
export function QuestionSheet({ workspace: w, questionId, theme, compact, onClose, openAgent, fallback }: { workspace: Workspace; questionId: string | null; theme: Theme; compact: boolean; onClose: () => void; openAgent?: (agentId: string) => void;
  /** The question as an Activity page carried it: an old settled one follow.get no longer sends (shared/history.ts). */
  fallback?: Question | null }) {
  const c = theme.colors;
  const q = questionId ? allQuestions(w).find(x => x.id === questionId) ?? (fallback?.id === questionId ? fallback : null) : null;
  const color = !q ? c.foregroundMuted : q.answer ? c.statusSuccess : q.closed ? c.foregroundMuted : c.statusWarning;
  return <Modal title={q ? `${q.id} · ${q.title}` : "Question"} icon={<Icon name={q?.answer ? "MessageCircleReply" : "MessageCircleQuestion"} size={18} color={color} />} open={!!q} onOpenChange={next => { if (!next) onClose(); }}>
    <Modal.Content contentContainerStyle={{ padding: compact ? 16 : 20 }}>
      {q && <QuestionBody key={q.id} workspace={w} question={q} theme={theme} compact={compact} openAgent={openAgent} onClose={onClose} dismissAt={compact ? "top" : "foot"} />}
    </Modal.Content>
  </Modal>;
}

/** The pill steps through open questions ("1 of 3") and answers them without leaving the chat. */
export function QuestionStepper({ workspace: w, theme, compact, openAgent, onAnswered, onDetails, bodyMaxHeight }: { workspace: ListWorkspace; theme: Theme; compact: boolean; openAgent?: (agentId: string) => void; onAnswered?: () => void; onDetails?: (id: string) => void; bodyMaxHeight?: number }) {
  const c = theme.colors; const t = text(c);
  // An answer on its way reads as answered (the overlaid workspace, answering-is-optimistic), so the pill steps on at
  // once; one that failed is open again and comes back as Not sent.
  // An outside run's asks too, once the pill's copy keeps them (no owner pill in this chat); one answered there is not open.
  const open = allQuestions(w).filter(q => isOpen(q) && !q.outside?.answeredThere).sort((a, b) => Number(questionState(b) === "stopped") - Number(questionState(a) === "stopped"));
  const [index, setIndex] = useState(0);
  const dismiss = useDismiss();
  if (!open.length) return null;
  const at = Math.min(index, open.length - 1);
  const q = open[at];
  const step = (by: number) => setIndex((at + by + open.length) % open.length);
  const arrow = (icon: string, label: string, by: number) => <Pressable accessibilityRole="button" accessibilityLabel={label} onPress={() => step(by)} hitSlop={6}
    style={state => ({ width: compact ? 40 : 26, height: compact ? 40 : 26, borderRadius: 6, alignItems: "center", justifyContent: "center", backgroundColor: state.pressed ? c.surface2 : (state as { hovered?: boolean }).hovered ? c.surface1 : "transparent" })}>
    <Icon name={icon} size={15} color={c.foregroundMuted} />
  </Pressable>;
  return <View style={{ gap: 8 }}>
    <View style={{ flexDirection: "row", alignItems: "center", gap: 6, minHeight: compact ? 40 : 26 }}>
      <Icon name={questionState(q) === "stopped" ? "CirclePause" : "MessageCircleQuestion"} size={14} color={c.statusWarning} />
      <RichText accessibilityRole="header" numberOfLines={2} style={[t.label, { flex: 1 }]}>{`${q.id} · ${q.title}`}</RichText>
      {open.length > 1 && <>
        <Text accessibilityLabel={`Question ${at + 1} of ${open.length}`} style={[t.small, { marginLeft: 4 }]}>{at + 1} of {open.length}</Text>
        {arrow("ChevronLeft", "Previous question", -1)}{arrow("ChevronRight", "Next question", 1)}
      </>}
      <QuestionDismissX workspaceId={w.id} questionId={q.id} theme={theme} compact={compact} onDismissed={onAnswered} dismiss={dismiss} />
    </View>
    <QuestionBody key={q.id} workspace={w} question={q} theme={theme} compact={compact} dense bodyMaxHeight={bodyMaxHeight} openAgent={openAgent} onAnswered={onAnswered} onDetails={onDetails ? () => onDetails(q.id) : undefined} dismissAt="host" />
  </View>;
}

const toneColor = (c: Colors, tone: ActivityTone) => tone === "merged" ? mergedColor(c) : tone === "success" ? c.statusSuccess : tone === "warning" ? c.statusWarning : tone === "danger" ? c.statusDanger : c.foregroundMuted;

/**
 * The workspace's log: a timeline of what happened, and every question under its ref. Paged (client/paged-list.tsx):
 * folded it shows the newest few, "Show all N" opens pages of PAGE.size, and a search finds across every page. Its rows
 * come a page at a time from follow.activity (the worker holds the whole history; follow.get carries only the newest,
 * shared/history.ts), with the panel's own copy drawn until the first page answers.
 */
export function ActivityCard({ workspace: w, theme, compact, now, open, toggle, onOpenQuestion }: { workspace: Workspace; theme: Theme; compact: boolean; now: number; open: (key: string) => boolean; toggle: (key: string) => void; onOpenQuestion: (id: string, question?: Question) => void }) {
  const c = theme.colors; const t = text(c);
  const [tab, setTab] = useState<ActivityTab>("timeline");
  const [page, setPage] = useState({ key: "", at: 0 });
  const all = open("activity");
  const read = useRpc(activityRpc);
  const [remote, setRemote] = useState<{ matches: number; total: number } | null>(null);
  // Activity searches both tabs at once on the worker; each tab chip then counts its own matches.
  const search = useSectionSearch<never>(w.id, "activity", { theme, compact, items: [], fields: () => [], remote });
  const query = search.query?.trim() ?? "";
  const searching = !!query;
  const paged = all || searching;
  const key = `${tab}|${query}|${paged}`;
  const at = page.key === key ? page.at : 0;
  const limit = paged ? PAGE.size : PAGE.preview;
  const input = { workspaceId: w.id, tab, ...(query ? { query } : {}), offset: at * limit, limit };
  const local = useMemo(() => ({ ...activityPage(w, input), error: null }), [w, tab, query, at, limit]); // eslint-disable-line react-hooks/exhaustive-deps
  const reply = useQuery({ queryKey: activityKey(w.id, w.updatedAt, tab, query, at * limit, limit), queryFn: () => read(input), placeholderData: keepPreviousData, staleTime: 15_000, refetchOnWindowFocus: false });
  // Until the worker answers this workspace's first page, the panel's own (bounded) copy draws it. So does an answer
  // in flight (answering-is-optimistic): the panel's copy has it answered, the worker's page doesn't yet. And when only
  // the workspace moved on (same page, newer copy), the previous page is staler than the panel's own until it lands.
  const pending = usePendingAnswers();
  const answering = (w.questions ?? []).some(q => inFlight(pending[pendingKey(w.id, q.id)]));
  const samePage = useRef("");
  const pageKey = `${tab}|${query}|${at * limit}|${limit}`;
  if (reply.data && !reply.isPlaceholderData) samePage.current = pageKey;
  const stale = reply.isPlaceholderData && samePage.current === pageKey;
  const d = !answering && !stale && reply.data && !reply.data.error && reply.data.tab === tab ? reply.data : local;
  const counts = d.counts;
  useEffect(() => { const next = searching ? { matches: counts.timeline + counts.questions, total: d.all } : null; setRemote(r => r?.matches === next?.matches && r?.total === next?.total ? r : next); }, [searching, counts.timeline, counts.questions, d.all]);
  const info = pageInfo(d.total, at, limit);
  if (!d.all && !searching) return null;
  const hasQuestions = searching ? counts.questions > 0 || counts.timeline > 0 : d.counts.questions > 0;
  const tabButton = (id: ActivityTab, label: string, count?: number) => {
    const selected = tab === id;
    return <Pressable key={id} accessibilityRole="tab" aria-selected={selected} accessibilityState={{ selected }} accessibilityLabel={count !== undefined ? `${label}, ${count}` : label} onPress={() => setTab(id)} hitSlop={4}
      style={state => ({ flexDirection: "row", alignItems: "center", gap: 5, minHeight: compact ? 36 : 24, paddingHorizontal: 6, borderRadius: 999, backgroundColor: selected ? c.surface2 : (state as { hovered?: boolean }).hovered ? c.surface1 : "transparent" })}>
      <Text style={{ color: selected ? c.foreground : c.foregroundMuted, fontSize: 12, fontWeight: "600" }}>{label}</Text>
      {count !== undefined && <Text style={{ color: c.foregroundMuted, fontSize: 12, fontVariant: ["tabular-nums"] }}>{count}</Text>}
    </Pressable>;
  };
  const tabs = (withCounts: boolean) => <View accessibilityRole="tablist" style={{ flexDirection: "row", gap: 0, marginVertical: -4 }}>{tabButton("timeline", "Timeline", withCounts ? counts.timeline : undefined)}{tabButton("questions", "Questions", counts.questions)}</View>;
  const rows = d.timeline, questions = d.questions;
  const empty = tab === "timeline" ? !rows.length : !questions.length;
  const footer = !paged
    ? d.total > PAGE.preview && <FoldRow theme={theme} compact={compact} open={false} onPress={() => toggle("activity")} icon="History" iconColor={c.foregroundMuted} label={`Show all ${d.total}`} />
    : (info.pages > 1 || !searching) && <Pager theme={theme} compact={compact} info={info} busy={reply.isFetching && reply.isPlaceholderData} noun={tab === "timeline" ? "events" : "questions"}
      onPage={p => setPage({ key, at: p })} onLess={searching ? undefined : () => { setPage({ key, at: 0 }); toggle("activity"); }} />;
  return <Card theme={theme} compact={compact} icon="Activity" title="Activity" search={search.header}
    fold={{ id: "activity", summary: info.page === 0 ? d.timeline[0]?.row.text ?? null : null }}
    right={<View style={{ flexDirection: "row", alignItems: "center", gap: 2 }}>{hasQuestions ? tabs(false) : null}{search.button}</View>}>
    {/* Searching: the tabs move under the field and count their matches, so a hit in the other tab is never hidden. */}
    {search.header && <View style={{ flexDirection: "row", paddingHorizontal: compact ? 14 : 12, paddingTop: 6, paddingBottom: 10 }}>{tabs(searching)}</View>}
    {searching && !counts.timeline && !counts.questions && <NoMatchRow section="activity" query={query} theme={theme} compact={compact} />}
    {searching && (counts.timeline > 0 || counts.questions > 0) && empty && <View style={{ paddingHorizontal: compact ? 14 : 12, paddingVertical: 10, borderTopWidth: 1, borderTopColor: c.border }}>
      <Text style={t.meta}>{`Nothing in ${tab === "timeline" ? "Timeline" : "Questions"} matches. ${tab === "timeline" ? counts.questions : counts.timeline} in ${tab === "timeline" ? "Questions" : "Timeline"}.`}</Text>
    </View>}
    {/* The timeline is drawn on the same rail as the stacks: a 2px line through 16px state nodes. */}
    {empty ? null : tab === "timeline" ? <View style={{ paddingHorizontal: 12, paddingTop: 4, paddingBottom: 6, borderTopWidth: 1, borderTopColor: c.border }}>
      {rows.map(({ row: r, hit }, i) => {
        const color = toneColor(c, r.tone);
        return <View key={r.key} style={{ flexDirection: "row", gap: 10 }}>
          <View style={{ width: 16, alignItems: "center" }}>
            <View style={{ width: 2, height: 8, backgroundColor: i === 0 && info.page === 0 ? "transparent" : c.border }} />
            <View style={{ width: 16, height: 16, borderRadius: 8, alignItems: "center", justifyContent: "center", backgroundColor: tint(color, c) }}><Icon name={r.icon} size={10} color={color} /></View>
            <View style={{ width: 2, flex: 1, minHeight: 4, backgroundColor: i === rows.length - 1 && info.page === info.pages - 1 ? "transparent" : c.border }} />
          </View>
          <View style={{ flex: 1, minWidth: 0, gap: 2, paddingTop: 6, paddingBottom: 8 }}>
            <View style={{ flexDirection: "row", alignItems: "baseline", gap: 8 }}>
              {hit ? <Marked numberOfLines={2} text={r.text} ranges={hit.ranges[0]} theme={theme} style={[t.body, { flex: 1 }]} /> : <RichText numberOfLines={2} style={[t.body, { flex: 1 }]}>{r.text}</RichText>}
              <Text style={t.small}>{ago(r.at, now)}</Text>
            </View>
            {(r.detail || r.took) && <RichText marks={hit && r.detail ? { ranges: hit.ranges[1], colors: c } : undefined} linkColor={c.foreground} numberOfLines={2} style={t.meta}>{[r.detail, r.took ? `took ${r.took}` : null].filter(Boolean).join(" · ")}</RichText>}
          </View>
        </View>;
      })}
    </View> : questions.map(({ question: q, hit }) => {
      // Until it reached the agent the row says where it is, in muted, like every other surface (answerStatus).
      const s = answerStatus(q);
      const status = questionStatus(q);
      const icon = q.answer ? "MessageCircleReply" : q.closed ? "MessageCircleOff" : "MessageCircleQuestion";
      const color = s?.delivered ? c.statusSuccess : q.answer || q.closed ? c.foregroundMuted : c.statusWarning;
      return <CardRow key={q.id} theme={theme} onPress={() => onOpenQuestion(q.id, q as Question)} accessibilityLabel={`${q.id}, ${q.title}. ${status}. Open`}>
        <View style={{ flexDirection: "row", gap: 9 }}>
          <View style={{ paddingTop: 2 }}><Icon name={icon} size={13} color={color} /></View>
          <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
            <View style={{ flexDirection: "row", alignItems: "baseline", gap: 8 }}>
              {hit ? <Marked numberOfLines={1} text={`${q.id} · ${q.title}`} ranges={hit.ranges[0]} theme={theme} style={[t.body, { flex: 1 }]} /> : <RichText plain numberOfLines={1} style={[t.body, { flex: 1 }]}>{`${q.id} · ${q.title}`}</RichText>}
              <Text style={t.small}>{ago(q.answer?.at ?? q.closed?.at ?? q.askedAt, now)}</Text>
            </View>
            {hit ? <Marked numberOfLines={2} text={status} ranges={hit.ranges[1]} theme={theme} style={[t.meta, !q.answer && !q.closed ? { color: c.statusWarning } : null]} />
              : <RichText plain numberOfLines={2} style={[t.meta, !q.answer && !q.closed ? { color: c.statusWarning } : null]}>{status}</RichText>}
          </View>
        </View>
      </CardRow>;
    })}
    {footer || null}
  </Card>;
}
