// A question's own context, the same on every surface that shows it (one-answer-flow-for-every-question): the agent's
import { useOpenLink } from "./open-link";
// note, the links its text doesn't carry, the PR it is about, and More context. QuestionBody draws it, and so does the brief card for
// each decision that is a tracked question, so a question in the chat timeline never drops what the panel shows.
import { View } from "react-native";
import { Pressable, Text } from "./text";
import { Icon } from "@getpaseo/plugin/client/ui";
import type { ListQuestion, ListWorkspace } from "../shared/list";
import { prLinksByNumber } from "../shared/presentation";
import { text, type Theme } from "./kit";
import { mergedColor } from "./theme";
import { PrLinksProvider, RichText } from "./rich-text";
import { QuestionMoreContext } from "./more-context";
import { CardLinkRow } from "./shown-cards";
import { CardHere } from "./card-data";
import { useContext, useState } from "react";
import { questionText } from "../shared/questions";

export function hostOf(url: string): string {
  try { return new URL(url).host.replace(/^www\./, ""); } catch { return ""; }
}

/**
 * Whether a question has context to draw: its note, the links its text doesn't carry, or its PR.
 */
export function hasQuestionContext(w: Pick<ListWorkspace, "prs" | "obligations">, q: ListQuestion, _inline = false): boolean {
  return !!q.background || questionText(q.question, q.links ?? []).below.length > 0 || (!!q.prKey && w.prs.some(p => p.key === q.prKey));
}

/** A note longer than this many characters (or lines) folds to three lines with More (one-question-block). */
const NOTE_FOLD_CHARS = 220;
const folds = (note: string) => note.length > NOTE_FOLD_CHARS || note.split("\n").length > 3;

/**
 * The note (three lines, then More), the links the question's text doesn't already carry, and the PR line. No task
 * line: the task's own row says it waits on the question (one-question-block). `dense` (the pill) keeps only the note.
 */
export function QuestionContext({ workspace: w, question: q, theme, dense = false, inline = false, compact = false }: { workspace: Pick<ListWorkspace, "prs" | "obligations"> & Partial<Pick<ListWorkspace, "id" | "shownCards">>; question: ListQuestion; theme: Theme; compact?: boolean; dense?: boolean; inline?: boolean }) {
  const open = useOpenLink();
  const here = useContext(CardHere);
  const [noteOpen, setNoteOpen] = useState(false);
  if (!hasQuestionContext(w, q, inline)) return null;
  const c = theme.colors; const t = text(c);
  const pr = q.prKey ? w.prs.find(p => p.key === q.prKey) : null;
  const links = questionText(q.question, q.links ?? []).below;
  const note = q.background ?? "";
  const fold = folds(note) && !noteOpen;
  return <View style={{ gap: 8 }}>
    {!!note && <View>
      <RichText selectable linkColor={c.foreground} numberOfLines={dense || fold ? 3 : undefined} style={t.meta}>{note}</RichText>
      {!dense && folds(note) && <Pressable accessibilityRole="button" accessibilityLabel={noteOpen ? `Show less of ${q.id}'s note` : `Show all of ${q.id}'s note`} hitSlop={6} onPress={() => setNoteOpen(o => !o)} style={{ alignSelf: "flex-start", minHeight: compact ? 44 : undefined, justifyContent: "center" }}>
        <Text style={[t.meta, { color: c.foreground, fontWeight: "600" }]}>{noteOpen ? "Less" : "More"}</Text>
      </Pressable>}
    </View>}
    {/* A card the agent showed in the view: one row (its thumbnail, title, what it holds, "below"); dense, one line. */}
    {w.id && links.filter(link => link.card && link.card !== here).map((link, i) => <CardLinkRow key={`card${i}`} workspace={{ id: w.id!, shownCards: w.shownCards }} cardId={link.card!} theme={theme} compact={compact} dense={dense} />)}
    {!dense && links.filter(link => !link.card).map((link, i) => <View key={i} style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
      <Icon name={link.url ? "Globe" : "FileText"} size={13} color={c.foregroundMuted} />
      {link.url ? <Pressable accessibilityRole="link" accessibilityLabel={`Open ${link.label || link.url}`} onPress={() => open(link.url!)} hitSlop={4}
        style={state => ({ flexShrink: 1, flexDirection: "row", alignItems: "baseline", gap: 8, opacity: state.pressed ? 0.7 : 1 })}>
        {/* The host is a sibling, not nested: on web an underline carries into nested text whatever its own style says. */}
        <Text numberOfLines={1} style={[t.meta, { flexShrink: 1, color: c.foreground, textDecorationLine: "underline" }]}>{link.label || link.url}</Text>
        {!!link.label && <Text numberOfLines={1} style={[t.meta, { color: c.foregroundMuted }]}>{hostOf(link.url)}</Text>}
      </Pressable> : <Text selectable numberOfLines={1} style={[t.meta, { flexShrink: 1, color: c.foreground }]}>{link.label ? `${link.label}  ` : ""}<Text style={{ color: c.foregroundMuted, fontFamily: "monospace", fontSize: 11 }}>{link.path}</Text></Text>}
    </View>)}
    {!dense && pr && <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
      <Icon name="GitPullRequest" size={13} color={pr.snapshot?.state === "MERGED" ? mergedColor(c) : c.foregroundMuted} />
      {/* "#142" opens the PR (a-row-that-names-a-pr-opens-it-in-one-click). */}
      <PrLinksProvider prs={prLinksByNumber([pr])}><RichText linkColor={c.foreground} numberOfLines={1} style={[t.meta, { flexShrink: 1 }]}>{`About #${pr.number}${pr.snapshot?.title ? ` · ${pr.snapshot.title}` : ""}`}</RichText></PrLinksProvider>
    </View>}
  </View>;
}

/** The context, then More context while the question is open: what QuestionBody and the brief card draw under the ask. */
export function QuestionContextBlock({ workspace: w, question: q, theme, compact, dense = false, inline = false, open, moreContext = true, openAgent, asking }: { workspace: ListWorkspace; question: ListQuestion; theme: Theme; compact: boolean; dense?: boolean; inline?: boolean; open: boolean; moreContext?: boolean; openAgent?: (agentId: string) => void;
  /** The question block's More context: its icon sits in the block's action row, so here only the ask's sheet and answer draw. */
  asking?: { open: boolean; setOpen: (open: boolean) => void } }) {
  return <>
    <QuestionContext workspace={w} question={q} theme={theme} compact={compact} dense={dense} inline={inline} />
    {open && moreContext && <QuestionMoreContext workspace={w} question={q} theme={theme} compact={compact} openAgent={openAgent} controlled={asking} />}
  </>;
}
