import { useSyncExternalStore } from "react";
import type { PluginClientContext, PluginTimelineItemProps } from "@getpaseo/plugin/client";
import { Icon } from "@getpaseo/plugin/client/ui";
import { RichText } from "./rich-text";
import { withAlpha } from "./theme";
import { TimelineCard } from "./timeline-card";
import { useCardsOn, useNewView, subscribeDisplay, displayValues } from "./display";
import { useContextStore } from "./more-context";
import { useLive, type LiveStore } from "./live";
import { timelineSupported } from "./created";
import { MOMENT_KIND, MOMENT_VERSION, momentCardSchema, momentLabel, momentView, type MomentCard, type MomentLive } from "../shared/moments";

/** Where a moment card opens Follow-up: a shown card, a question to answer, or Your questions. */
export type MomentTarget = { kind: "card"; id: string } | { kind: "question"; id: string } | { kind: "questions" };

export type MomentDeps = {
  store: LiveStore;
  /**
   * The one way a moment card opens Follow-up (index.client.tsx): the workspace's view, docked beside the chat or its
   * tab, at the target; the new view's reader at its row, today's view scrolled to it.
   */
  open(workspaceId: string, target: MomentTarget, compact: boolean): void;
};

/** Questions you ask in chat, live: off only once a Display read said so (unknown is on, invariant 7). */
const useChatQuestionsOn = () => useSyncExternalStore(subscribeDisplay, () => displayValues()?.enable_chat_questions !== false, () => true);

const GLYPH: Record<MomentCard["kind"], string> = { card: "LayoutList", question: "MessageCircleQuestion", "chat-question": "MessageSquareReply" };
const HINT = { card: "Opens the card in Follow-up", question: "Opens the question in Follow-up to answer it", questions: "Opens Your questions in Follow-up" } as const;

/**
 * Follow-up's moments in an agent's chat (shared/moments.ts): a card shown, a question asked, a question the developer
 * asked in chat. Live from the stores the client already keeps (the live list, Your questions), so a card makes no
 * request of its own. A Display switch turned off after the call draws nothing (#457).
 */
function MomentCardView({ item, theme, layout, deps }: PluginTimelineItemProps<MomentCard> & { deps: MomentDeps }) {
  const c = theme.colors;
  const card = item.data;
  const cardsOn = useCardsOn();
  const chatOn = useChatQuestionsOn();
  const newView = useNewView();
  const { requests } = useContextStore();
  const workspaceId = card.kind === "chat-question" ? null : card.workspaceId;
  const workspace = useLive(deps.store, () => workspaceId ? deps.store.get(workspaceId) ?? null : null);
  if ((card.kind === "card" && !cardsOn) || (card.kind === "chat-question" && !chatOn)) return null;
  const request = card.kind === "chat-question" ? requests.find(r => r.id === card.requestId) ?? null : null;
  const live: MomentLive = card.kind === "chat-question" ? { request, newView } : { workspace: workspace as MomentLive["workspace"], newView };
  const view = momentView(card, live);
  const tone = view.tone === "warning" ? c.statusWarning : view.tone === "success" ? c.statusSuccess : c.foregroundMuted;
  const workspaceOf = card.kind === "chat-question" ? request?.workspaceId : card.workspaceId;
  const target: MomentTarget | null = view.opens === "card" && card.kind === "card" ? { kind: "card", id: card.id }
    : view.opens === "question" && card.kind === "question" ? { kind: "question", id: card.id }
    : view.opens === "questions" ? { kind: "questions" } : null;
  const open = target && workspaceOf ? () => deps.open(workspaceOf, target, layout.compact) : null;
  return <TimelineCard theme={theme} compact={layout.compact} glyph={<Icon name={GLYPH[card.kind]} size={15} color={view.tone === "warning" ? c.statusWarning : c.foregroundMuted} />}
    title={view.title} titleRich strong={!!open} edge={view.tone === "warning" ? withAlpha(c.statusWarning, 0.55) : null} word={view.word} wordColor={tone} meta={view.meta} onPress={open} label={momentLabel(view)} hint={view.opens ? HINT[view.opens] : undefined}>
    {!!view.answer && <RichText plain numberOfLines={2} style={{ color: c.foreground, fontSize: 12, lineHeight: 17, marginTop: 4 }}>{view.answer}</RichText>}
  </TimelineCard>;
}

/** The renderer; the transform is client/chat.tsx's one tool_call transformer (`followChatItem`). */
export function contributeMoments(client: PluginClientContext, deps: MomentDeps): () => void {
  if (!timelineSupported(client)) return () => {};
  const remove = client.addTimelineRenderer({ kind: MOMENT_KIND, version: MOMENT_VERSION, schema: momentCardSchema, Component: props => <MomentCardView {...props} deps={deps} /> });
  return () => { void remove(); };
}
