import { useContext, useEffect, useRef, useState, type ReactNode } from "react";
import { View, type NativeScrollEvent, type NativeSyntheticEvent, type ScrollView as NativeScrollView } from "react-native";
import { Icon, ScrollView } from "@getpaseo/plugin/client/ui";
import { usePaseo } from "@getpaseo/plugin/client";
import { Pressable, Text } from "./text";
import type { InboxStore } from "./inbox-store";
import { useInbox } from "./inbox";
import { AgentLines } from "./now-lines";
import { FoldButton, PANEL_FOLDS, useFold } from "./fold";
import { HintBubble, HintIcon, useHint } from "./hint";
import { ReplyBox } from "./home";
import { LetListOut, RaiseSlot } from "./float-over";
import { TurnView, useTurn } from "./turn-view";
import { useMarkTimelineOnScreen } from "./on-screen";
import { Spinner } from "./motion";
import { PrLinksProvider } from "./rich-text";
import { prLinksByNumber } from "../shared/presentation";
import { raised, runningColor, type Colors } from "./theme";
import type { Theme } from "./kit";
import type { Workspace } from "../shared/model";
import type { InboxRow } from "../shared/inbox";
import { MAX_TURNS, turnSource, type Turn } from "../shared/turn";
import { useChatBeside } from "./composers";
import { IconButton } from "./kit";

/** Where the workspace view is mounted. Only two things differ by place: the head's own controls and the reply box. */
export type ViewPlace = "home" | "panel" | "tab";

const NO_INBOX = { subscribe: () => () => undefined, version: () => 0, rows: () => [] } as unknown as InboxStore;
const NO_ROWS: readonly InboxRow[] = [];

export const STEPS_HINT = "The agent's chat: live while it's awake, or its saved chat while it's asleep, so it isn't woken.";
const HOME_REPLY_HINT = " Sending clears Needs you; Sign off & next moves on without a reply.";

/**
 * The agent card (docs/client.md#the-workspace-view): one row per agent (client/now-lines.tsx), then the Chat section's body
 * (the peek's rows, client/turn-view.tsx: the developer's messages, the agent's replies, steps grouped) and the reply box
 * right under it, so reading and replying are one place. The card has one header line: the selected agent's row carries
 * the Chat controls at its right end (the ? hint, the caption, the fold and Open chat), so who and their state lead and
 * what to do with their chat follows on the same line. With several agents every agent keeps its row (each one's state
 * at a glance) and a row switches the body and the box to its agent, its controls moving with the selection; Cmd/Ctrl
 * opens its chat. The body reads live while shown and an unloaded agent's saved transcript otherwise, never waking it
 * (invariant 1). The fold folds the body and the box; the rows stay.
 *
 * The side panel (`place` "panel") sits beside the workspace's chat, so it never draws the reply box and its Chat
 * starts folded; the developer's own fold choice wins everywhere (invariant 132). Home's pane and the main tab mark
 * the selected agent's timeline as on screen while its body shows, so its status-line peek stays shut.
 */
export function AgentCard({ workspace: w, inbox, theme, compact, steps, now, place, openAgent, onSent, reply, chat: chatShown = true }: {
  workspace: Workspace; inbox?: InboxStore; theme: Theme; compact: boolean;
  /** How many rows of steps the layout tier shows (shared/workspace-layout.ts). */
  steps: number; now: number; place: ViewPlace;
  openAgent?: (agentId: string) => void;
  /** After a reply went out (Home refreshes its inbox rows). */
  onSent?: () => void;
  /** Draw the reply box under the Chat section: never in the side panel, and not on a phone's Home, whose dock has it. */
  reply: boolean;
  /**
   * Draw the Chat section at all. The desktop side panel sits beside the agent's own chat, so it draws the agent rows
   * alone (invariant 196, pass 2: "the sidebar shouldn't have the chat thing at all"); a side question goes in that chat.
   */
  chat?: boolean;
}) {
  const c = theme.colors;
  const rows = useInbox(inbox ?? NO_INBOX, () => inbox?.rows() ?? NO_ROWS);
  const [selected, setSelected] = useState(w.mainAgentId);
  // A new main agent (Make main agent, a claim) moves the card to it.
  useEffect(() => { setSelected(w.mainAgentId); }, [w.mainAgentId]);
  const name = selected === w.mainAgentId ? "the main agent" : rows.find(r => r.agentId === selected)?.title?.trim() || w.taskAgents?.[selected]?.title?.trim() || "the agent";
  const pick = (agentId: string, chat: boolean) => { if (chat && openAgent) openAgent(agentId); else setSelected(agentId); };
  // Beside that same agent's chat (the side panel next to Paseo's agent view), Chat would repeat what's on screen, so
  // the card keeps its agent rows and leaves Chat out (a-chat-beside-isn-t-repeated). Another agent's Chat still shows.
  const beside = useChatBeside(place === "panel" ? selected : null) || !chatShown;
  const chat = useChat(selected, place, !beside);
  // The reply box's `/` list open below the box draws past the card's edge, like the hint (client/float-over.ts).
  const [listOut, setListOut] = useState(false);
  const out = chat.hintOpen || listOut;
  // In columns the card sits in its own slot: the slot rises with it, over the cards after it.
  const raise = useContext(RaiseSlot);
  useEffect(() => { raise?.(out); }, [raise, out]);
  const controls = beside ? undefined : (offset: number) => <ChatControls chat={chat} agentId={selected} name={name} theme={theme} compact={compact} openAgent={openAgent} reply={reply} offset={offset} />;
  // No agent has a row (nothing known about it yet): the plain Chat header keeps the controls.
  const plain = beside ? null : <ChatHeader chat={chat} theme={theme} compact={compact}><ChatControls chat={chat} agentId={selected} name={name} theme={theme} compact={compact} openAgent={openAgent} reply={reply} named={false} /></ChatHeader>;
  return <View {...({ dataSet: { followAgentCard: "" } } as object)} style={[{ marginHorizontal: compact ? 16 : 12, marginTop: 12, borderRadius: 8, overflow: out ? "visible" : "hidden", zIndex: out ? 30 : undefined, backgroundColor: c.surface0 }, raised(c)]}>
    <LetListOut.Provider value={setListOut}>
    <View style={{ zIndex: chat.hintOpen ? 30 : undefined }}>
      <AgentLines workspace={w} inbox={inbox} theme={theme} compact={compact} now={now} openAgent={openAgent} peek={place === "panel"} bare selected={selected} onSelect={pick}
        controls={controls} raised={chat.hintOpen} fallback={plain} />
    </View>
    {!beside && chat.open && <View style={{ borderTopWidth: 1, borderTopColor: c.border, paddingTop: 4 }}>
      <ChatBody chat={chat} agentId={selected} name={name} theme={theme} compact={compact} steps={steps} reply={reply} prs={w.prs} onSent={onSent} />
    </View>}
    </LetListOut.Provider>
  </View>;
}

/** One agent's Chat state: its fold, its read (never waking it), how far back it reads, and its ? hint. */
function useChat(agentId: string | null, place: ViewPlace, shown = true, onHint?: (open: boolean) => void) {
  const fold = useFold(PANEL_FOLDS.steps, place !== "panel");
  const open = fold.open;
  useMarkTimelineOnScreen(place !== "panel" && open ? agentId : null);
  // How many turns back it reads (Show earlier messages), per agent for the app session, so a remount keeps it.
  const [turns, setTurns] = useState(() => readBack(agentId));
  useEffect(() => { setTurns(readBack(agentId)); }, [agentId]);
  const turn = useTurn(agentId, open && shown, turns);
  const earlier = () => { if (!agentId) return; const next = Math.min(MAX_TURNS, turns + 1); turnsBack.set(agentId, next); setTurns(next); };
  const [hintOpen, setHintOpen] = useState(false);
  const help = useHint(next => { setHintOpen(next); onHint?.(next); });
  // A failed refresh keeps the rows it has and says so in the caption; with nothing read yet, the error takes their place.
  const stale = !!turn.error && !!turn.turn;
  const caption = stale ? "couldn't refresh" : turn.running ? "live" : turnSource(turn);
  return { fold, open, turn, turns, earlier, help, hintOpen, stale, caption, place };
}
type ChatState = ReturnType<typeof useChat>;

const chatHint = (chat: ChatState, reply: boolean) => STEPS_HINT + (chat.place === "home" && reply ? HOME_REPLY_HINT : "");

/**
 * Chat's controls, at the right end of a header line (the agent card's selected row, or the plain Chat header): the
 * ? hint, the fold (the caption "live", "saved chat" or "couldn't refresh" with its chevron; its name stays "Chat,
 * <caption>") and Open chat. The hint bubble opens under the line they sit on.
 */
function ChatControls({ chat, agentId, name, theme, compact, openAgent, reply = false, offset = 0, named = true }: {
  chat: ChatState; agentId: string | null; name: string; theme: Theme; compact: boolean; openAgent?: (agentId: string) => void; reply?: boolean;
  /** Drawn this far down (the agent row's first line). */
  offset?: number;
  /** The fold names its section ("Chat · live"): on an agent's row, where nothing else says what it folds. */
  named?: boolean;
}) {
  const c = theme.colors;
  const hint = chatHint(chat, reply);
  return <>
    <View style={{ flexShrink: 1, minWidth: 0, flexDirection: "row", alignItems: "center", gap: compact ? 0 : 2, paddingLeft: 8, paddingRight: compact ? 4 : 6, marginTop: offset }}>
      <HintIcon hint={chat.help} text={hint} theme={theme} compact={compact} label="About Chat" />
      <FoldButton open={chat.open} onToggle={chat.fold.toggle} label={chat.caption ? `Chat, ${chat.caption}` : "Chat"} theme={theme} chevron="end"
        style={(hovered, pressed) => ({ flexShrink: 1, minWidth: compact ? 44 : 28, flexDirection: "row", alignItems: "center", justifyContent: "flex-end", gap: 5, paddingHorizontal: compact ? 10 : 6, minHeight: compact ? 44 : 28, borderRadius: 6, backgroundColor: pressed ? c.surface2 : hovered ? c.surface1 : "transparent" })}>
        {named && <Text numberOfLines={1} style={{ flexShrink: 0, color: c.foregroundMuted, fontSize: 12, fontWeight: "500" }}>Chat</Text>}
        {named && !!chat.caption && <Text style={{ flexShrink: 0, color: c.foregroundMuted, fontSize: 12 }}>·</Text>}
        {chat.turn.running && !chat.stale && <View style={{ width: 6, height: 6, borderRadius: 3, backgroundColor: runningColor(c) }} />}
        {!!chat.caption && <Text numberOfLines={1} style={{ flexShrink: 1, color: c.foregroundMuted, fontSize: 12 }}>{chat.caption}</Text>}
      </FoldButton>
      {openAgent && agentId && <IconButton icon="Maximize2" label={`Open ${name}'s chat`} theme={theme} compact={compact} tooltip onPress={() => openAgent(agentId)} />}
    </View>
    <HintBubble hint={chat.help} text={hint} theme={theme} align="end" />
  </>;
}

/** A header line titled "Chat", for where no agent row carries the controls (Home's pane without a workspace, the Overseer). */
function ChatHeader({ chat, theme, compact, children }: { chat: ChatState; theme: Theme; compact: boolean; children: ReactNode }) {
  const c = theme.colors;
  return <View style={{ zIndex: chat.hintOpen ? 30 : undefined, flexDirection: "row", alignItems: "center", minHeight: compact ? 56 : 40 }}>
    <Text numberOfLines={1} style={{ flex: 1, minWidth: 0, paddingLeft: compact ? 14 : 12, color: c.foreground, fontSize: compact ? 13 : 12, fontWeight: "600" }}>Chat</Text>
    {children}
  </View>;
}

/** Chat's body and (when `reply`) the reply box under it. */
function ChatBody({ chat, agentId, name, theme, compact, steps, reply, prs = [], onSent, empty }: {
  chat: ChatState; agentId: string | null; name: string; theme: Theme; compact: boolean; steps: number; reply: boolean; prs?: Workspace["prs"]; onSent?: () => void; empty?: string;
}) {
  const paseo = usePaseo();
  return <>
    <View style={{ paddingHorizontal: compact ? 14 : 12, paddingBottom: reply ? 0 : 12 }}>
      <StepsBody key={agentId ?? ""} height={stepsHeight(steps, compact)} theme={theme} compact={compact} turn={chat.turn.turn} error={chat.turn.turn ? null : chat.turn.error} waiting={!!agentId && !chat.turn.turn && !chat.turn.error}
        empty={empty ?? (reply ? "No messages yet. Write to the agent below, or open its chat." : "No messages yet. Open its chat to write to it.")}
        prs={prs} turns={chat.turns} onEarlier={chat.earlier} />
    </View>
    {reply && agentId && <ReplyBox theme={theme} compact={compact} agentName={name} hint={null} placeholder={`Reply to ${name}`} target={{ kind: "agent", agentId }} draft={agentId}
      onSend={async (text, images) => { await paseo.agents.ref(agentId).send(text, images?.length ? { images } : undefined); onSent?.(); }} />}
  </>;
}

/**
 * The Chat section on its own, for one agent, under a plain "Chat" header with the same controls: Home's pane for a
 * row with no workspace and the Overseer. Never wakes the agent.
 */
export function RecentSteps({ agentId, name, theme, compact, steps, place, reply, prs = [], onSent, onHint, empty, openAgent }: {
  agentId: string | null; name: string; theme: Theme; compact: boolean; steps: number; place: ViewPlace; reply: boolean;
  prs?: Workspace["prs"]; onSent?: () => void;
  /** The ? hint opened or closed (the owner lets it draw past its edge). */
  onHint?: (open: boolean) => void;
  /** What an empty turn says; the default points at the reply box or the chat. */
  empty?: string;
  /** Opens the agent's own chat tab (the header's button); the one way the surface already navigates. */
  openAgent?: (agentId: string) => void;
}) {
  const chat = useChat(agentId, place, true, onHint);
  return <View style={{ zIndex: chat.hintOpen ? 30 : undefined }}>
    <ChatHeader chat={chat} theme={theme} compact={compact}>
      <ChatControls chat={chat} agentId={agentId} name={name} theme={theme} compact={compact} openAgent={openAgent} reply={reply} named={false} />
    </ChatHeader>
    {chat.open && <ChatBody chat={chat} agentId={agentId} name={name} theme={theme} compact={compact} steps={steps} reply={reply} prs={prs} onSent={onSent} empty={empty} />}
  </View>;
}

/** Turns read back per agent this app session (Show earlier messages), so a remount or a fold keeps the scroll-back. */
const turnsBack = new Map<string, number>();
const readBack = (agentId: string | null) => (agentId && turnsBack.get(agentId)) || 1;

/**
 * The steps' fixed height: from the layout tier's row count (shared/workspace-layout.ts), so it never jumps with what
 * it holds; the rows scroll inside it. A phone gets a little more, its rows wrap sooner.
 */
export function stepsHeight(rows: number, compact: boolean): number {
  return Math.round(Math.min(460, Math.max(compact ? 300 : 260, rows * 50)));
}

/** Within this many pixels of the end counts as reading the newest step: new rows keep it pinned. */
const PIN_SLACK = 24;
/** A quick read draws nothing; the spinner shows only after this, so a cached or fast read never flashes it. */
const SPINNER_DELAY_MS = 300;

/**
 * The Chat section's body (invariant 135): one fixed-height scroll, the same for a live turn and a saved one. It opens at the
 * newest step and stays there as steps arrive, unless the developer scrolled up: then a Latest button takes them
 * down. Show earlier messages at the top reads one more turn back (saved transcript or live tail, never waking), and
 * keeps what was on screen where it was.
 */
function StepsBody({ height, theme, compact, turn, error, waiting, empty, prs, turns, onEarlier }: {
  height: number; theme: Theme; compact: boolean; turn: Turn | null; error: string | null; waiting: boolean; empty: string;
  prs: Workspace["prs"]; turns: number; onEarlier: () => void;
}) {
  const c = theme.colors;
  const ref = useRef<NativeScrollView | null>(null);
  const m = useRef({ y: 0, view: 0, content: 0, pinned: true, anchor: null as null | { content: number; y: number } });
  const [fresh, setFresh] = useState(false);
  const [spin, setSpin] = useState(false);
  // Scrolled off the top: a hairline marks the edge, so a line cut there reads as more above, not a glitch.
  const [under, setUnder] = useState(false);
  useEffect(() => { if (!waiting) { setSpin(false); return; } const t = setTimeout(() => setSpin(true), SPINNER_DELAY_MS); return () => clearTimeout(t); }, [waiting]);
  // A read back lands as a new turn object with more rows; until then the control says it's reading.
  const [asked, setAsked] = useState<Turn | null>(null);
  const loadingEarlier = !!asked && asked === turn;
  useEffect(() => { if (asked && asked !== turn) setAsked(null); }, [turn, asked]);
  const onScroll = (e: NativeSyntheticEvent<NativeScrollEvent>) => {
    const { contentOffset, layoutMeasurement, contentSize } = e.nativeEvent;
    m.current.y = contentOffset.y; m.current.view = layoutMeasurement.height; m.current.content = contentSize.height;
    m.current.pinned = contentOffset.y + layoutMeasurement.height >= contentSize.height - PIN_SLACK;
    if (m.current.pinned && fresh) setFresh(false);
    if ((contentOffset.y > 2) !== under) setUnder(contentOffset.y > 2);
  };
  const onContent = (_w: number, h: number) => {
    const before = m.current.content; m.current.content = h;
    const anchor = m.current.anchor;
    if (anchor && h > anchor.content) { m.current.anchor = null; ref.current?.scrollTo({ y: anchor.y + (h - anchor.content), animated: false }); return; }
    if (m.current.pinned) ref.current?.scrollToEnd({ animated: false });
    else if (h > before + 1) setFresh(true);
  };
  const toEnd = () => { m.current.pinned = true; setFresh(false); ref.current?.scrollToEnd({ animated: true }); };
  const earlier = () => { m.current.anchor = { content: m.current.content, y: m.current.y }; m.current.pinned = false; setAsked(turn); onEarlier(); };
  const note = (text: string) => <View style={{ height, justifyContent: "center" }}><Text style={{ color: c.foregroundMuted, fontSize: 12, lineHeight: 17 }}>{text}</Text></View>;
  if (error) return note(`Couldn't read the steps: ${error}`);
  if (!turn) return <View style={{ height, justifyContent: "center", alignItems: "flex-start" }}>{spin && <Spinner color={c.foregroundMuted} size={12} label="Reading the agent's steps" />}</View>;
  if (turn.empty) return note(empty);
  const more = !!turn.older && turns < MAX_TURNS;
  return <View style={{ height }}>
    <ScrollView ref={ref} style={{ flex: 1 }} contentContainerStyle={{ paddingTop: more ? 0 : 4, paddingBottom: 8, gap: 8 }} onScroll={onScroll} scrollEventThrottle={32}
      onContentSizeChange={onContent} onLayout={e => { m.current.view = e.nativeEvent.layout.height; if (m.current.pinned) ref.current?.scrollToEnd({ animated: false }); }}
      showsVerticalScrollIndicator nestedScrollEnabled {...({ dataSet: { followSteps: "" } } as object)}>
      {more && <EarlierButton c={c} compact={compact} loading={loadingEarlier} onPress={earlier} />}
      <PrLinksProvider prs={prLinksByNumber(prs)}><TurnView turn={turn} theme={theme} compact={compact} full /></PrLinksProvider>
    </ScrollView>
    {under && <View pointerEvents="none" style={{ position: "absolute", left: 0, right: 0, top: 0, height: 1, backgroundColor: c.border }} />}
    {fresh && <View pointerEvents="box-none" style={{ position: "absolute", left: 0, right: 0, bottom: 10, alignItems: "center" }}>
      <Pressable accessibilityRole="button" accessibilityLabel="Go to the latest steps" onPress={toEnd}
        style={state => ({ flexDirection: "row", alignItems: "center", gap: 5, minHeight: compact ? 36 : 28, paddingHorizontal: 12, borderRadius: 999, borderWidth: 1, borderColor: c.border,
          backgroundColor: (state as { hovered?: boolean }).hovered || state.pressed ? c.surface2 : c.surface1, ...raised(c) })}>
        <Icon name="ArrowDown" size={13} color={c.foreground} />
        <Text style={{ color: c.foreground, fontSize: 12, fontWeight: "500" }}>Latest</Text>
      </Pressable>
    </View>}
  </View>;
}

function EarlierButton({ c, compact, loading, onPress }: { c: Colors; compact: boolean; loading: boolean; onPress: () => void }) {
  return <Pressable accessibilityRole="button" accessibilityLabel="Show earlier messages" disabled={loading} onPress={onPress}
    style={state => ({ flexDirection: "row", alignItems: "center", justifyContent: "center", gap: 6, minHeight: compact ? 40 : 30, borderRadius: 6,
      backgroundColor: (state as { hovered?: boolean }).hovered || state.pressed ? c.surface1 : "transparent" })}>
    {loading ? <Spinner color={c.foregroundMuted} size={12} label="Reading earlier messages" /> : <Icon name="ChevronUp" size={13} color={c.foregroundMuted} />}
    <Text style={{ color: c.foregroundMuted, fontSize: 12, fontWeight: "500" }}>{loading ? "Reading earlier messages" : "Show earlier messages"}</Text>
  </Pressable>;
}
