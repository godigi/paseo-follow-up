import { drawn } from "../shared/plain-words";
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Platform, View } from "react-native";
import { Icon } from "@getpaseo/plugin/client/ui";
import { usePaseo, useRpc } from "@getpaseo/plugin/client";
import { Pressable, Text } from "./text";
import { ScrollView } from "./keyboard";
import { RichText } from "./rich-text";
import { Button, IconButton, focusRing, text, type Theme } from "./kit";
import { headlineColor, readable, runningColor, toneColor } from "./theme";
import { CardOpenContext, ShownCard } from "./shown-cards";
import { useCards, type ViewCard } from "./card-data";
import { useCardsOn } from "./display";
import { useFold } from "./fold";
import { useLinked, LinkedGlyph } from "./linked";
import { openLinkQuietly } from "./open-link";
import { QuestionBody } from "./questions";
import { PrDetail } from "./pr-sheet";
import { RecentSteps } from "./agent-card";
import { ReplyBox } from "./home";
import { NeedsYouList } from "./needs-you";
import { agentTreeRpc } from "../shared/contracts";
import { freshLabel, pointedCards, stableOrder, startsFolded } from "../shared/card-view";
import { ago, needsYou, prTone, stackOrder, type NeedItem } from "../shared/attention";
import { compactPrStatus, checksState } from "../shared/pr-status";
import { followUpObligations } from "../shared/follow-up";
import { workspaceNow, lowerLead } from "../shared/now";
import { ChipLine, useRowChipActions, type ChipRow } from "./row-chips";
import type { RowChip, RowChips } from "../shared/row-chips";
import { indexSections, needChips, needLook, needsCount, needsEntries, sectionSummary, stackRows, keyIntent, queuedWords, readerFor, rowSelect, viewAtRow, type IndexSection } from "../shared/view-r";
import { takeViewAt, useViewAt } from "./view-at";
import type { AgentTreeNode, InboxRow } from "../shared/inbox";
import type { Pr, Workspace } from "../shared/model";
import type { ViewPlace } from "./agent-card";
import type { BlockBrief } from "../shared/needs-block";
import { allQuestions } from "../shared/outside-run";

/**
 * The new workspace view (Display `enable_new_workspace_view`, beta; invariant 220): an index and a reader. A narrow
 * index lists everything in the workspace as one-line rows under today's section names; the reader shows the selected
 * row whole. Off, the view draws as it always did (client/panel.tsx); nothing here runs.
 *
 * - Index order (shared/view-r.ts `indexSections`): the goal, Needs you, Agents, Pull requests, Spec and linked,
 *   Tasks, Cards. On narrow surfaces (the side panel, a phone) the goal sits below Needs you. Every section folds from
 *   its header (click or Enter); folded, the header keeps its count and its most urgent state in words. Folds are
 *   remembered per device (`useFold`); Needs you starts open.
 * - Agents are a tree: an agent with subagents (Paseo's parentAgentId, the inbox row's `subagents`) has a folded
 *   "N subagents" row; opening it reads follow.agent-tree (the worker's directory snapshot, never a wake) and shows
 *   them nested, each with its state; any opens in the reader. That row only folds: the reader keeps what it shows.
 * - Pull requests: one row per stack ("Checkout retries · 4 PRs · 1 to fix") and one per PR outside a stack. A stack
 *   opens in the reader base to top; the section header's "All" opens every stack and lone PR, merged ones folded.
 * - The goal row opens the overview (the goal, what the work waits on, the main agent's last messages) at any time.
 * - Keys (web): j/k and ↑/↓ walk the rows; Enter or → moves into the reader; a–e pick a question's option, ⌘↵ sends;
 *   Esc or ← goes back to the index.
 * - Selecting is view state, never an action: every action in the reader is the same RPC and tool as before.
 */

type Open =
  | { kind: "need"; item: NeedItem } | { kind: "brief" } | { kind: "permissions" }
  | { kind: "card"; id: string; from?: Open } | { kind: "earlier" }
  | { kind: "pr"; key: string } | { kind: "stack"; stack: string } | { kind: "prs-all" }
  | { kind: "task"; id: string } | { kind: "tasks-done" }
  | { kind: "spec" } | { kind: "link"; key: string } | { kind: "links-all" }
  | { kind: "agent"; id: string; node?: AgentTreeNode } | { kind: "subagents"; id: string }
  | { kind: "overview" };
type Row = { key: string; section: IndexSection; icon: string; color: string; title: string; meta?: string | null; metaColor?: string; open: Open; a11y?: string; muted?: boolean; depth?: number; expanded?: boolean;
  /** A Needs-you question's one-click chips (invariant 200, needChips): answer from the index; Read opens it in the reader. */
  chips?: RowChips | null };
type OnChip = (s: ChipRow, chip: RowChip) => void;

/** What the view's Needs-you list is built from: the permissions, the brief (folding into its question) and the questions. */
export const needsExtra = (w: Workspace, parts: Pick<ReaderParts, "permissionCount" | "brief">) => ({ permissions: parts.permissionCount, brief: parts.brief?.ask ?? null, questions: allQuestions(w) });

export const INDEX_W = (width: number) => width >= 1400 ? 320 : width >= 1100 ? 300 : 272;
const LINKS_SHOWN = 3;
const SECTION_LABEL: Record<IndexSection, string> = { goal: "", needs: "Needs you", prs: "Pull requests", cards: "Cards", tasks: "Tasks", links: "Spec and linked", agents: "Agents" };

export type ReaderParts = {
  /** The send queue and its repairs (MessagesCard). */
  messages: ReactNode;
  /** Pending permissions, Allow and Deny. */
  permissions: ReactNode;
  permissionCount: number;
  /** The main agent's open brief and its card; `ask` is what folds it into its question (shared/needs-block.ts). */
  brief: { title: string; card: ReactNode; ask: BlockBrief } | null;
  /** Spec and linked's sheet (edit the spec link and the linked items). */
  editLinks: () => void;
};

const openKey = (o: Open): string => o.kind === "need" ? `need:${o.item.key}` : o.kind === "card" ? `card:${o.id}` : o.kind === "pr" ? `pr:${o.key}` : o.kind === "stack" ? `stack:${o.stack}`
  : o.kind === "task" ? `task:${o.id}` : o.kind === "link" ? `link:${o.key}` : o.kind === "agent" ? `agent:${o.id}` : o.kind === "subagents" ? `subagents:${o.id}` : o.kind;

export function ViewR({ workspace: w, theme, compact, now, place, wide, width, header, top, rows, openAgent, browserReady, parts, jump }: {
  /** The header's "5 need you" / "1 to fix", pressed: select the first ask, or the first PR to fix. */
  jump?: { to: "needs" | "fix"; at: number } | null;
  workspace: Workspace; theme: Theme; compact: boolean; now: number; place: ViewPlace; wide: boolean; width: number;
  header: ReactNode; top?: ReactNode; rows: readonly InboxRow[]; openAgent?: (id: string) => void; browserReady: boolean; parts: ReaderParts;
}) {
  const c = theme.colors;
  const [openSubs, setOpenSubs] = useState<readonly string[]>([]);
  const index = useIndexRows(w, theme, now, rows, wide, parts, openSubs);
  const needs = index.rows.filter(r => r.section === "needs" && r.open.kind !== "overview");
  const [selKey, setSelKey] = useState<string | null>(null);
  const [opened, setOpened] = useState<Open | null>(null);
  const [narrowOpen, setNarrowOpen] = useState(false);
  const lastNeed = useRef(0);
  const readerRef = useRef<View>(null);
  const byKey = new Map(index.rows.map(r => [r.key, r]));
  let sel: Row | null = selKey ? byKey.get(selKey) ?? null : null;
  // The selected ask left the index (answered, merged, sent): the next ask in its place, else the overview.
  const gone = !!selKey && !sel && (opened?.kind === "need" || opened?.kind === "brief" || opened?.kind === "permissions");
  if (gone || (!selKey && wide && needs.length && !opened)) sel = needs[Math.min(lastNeed.current, needs.length - 1)] ?? null;
  // A "N subagents" row only folds: the reader keeps what it shows (readerFor, agents-as-a-tree).
  const open: Open = readerFor<Open>(sel?.open ?? null, gone ? null : opened, (a, b) => openKey(a) === openKey(b), { kind: "overview" });
  useEffect(() => { if (sel && sel.key !== selKey) setSelKey(sel.key); }, [sel?.key]); // eslint-disable-line react-hooks/exhaustive-deps
  // A chip answers in place (the row holds "Sending … Undo" for the window); Read opens the row in the reader.
  // Through a ref, so a redraw never hands every chip line a new handler.
  const pickRef = useRef<(key: string) => void>(() => undefined);
  const onChip = useRowChipActions(null, useCallback((s: ChipRow) => pickRef.current(s.key), []));
  const toggleSubs = (id: string) => setOpenSubs(prev => prev.includes(id) ? prev.filter(x => x !== id) : [...prev, id]);
  pickRef.current = key => { const r = byKey.get(key); if (r) pick(r); };
  const pick = (row: Row | null, o?: Open, how: "press" | "step" = "press") => {
    const does = rowSelect(row?.open.kind ?? "", how);
    if (row?.open.kind === "subagents") { if (does.fold) toggleSubs(row.open.id); if (does.select) { setOpened(open); setSelKey(row.key); } return; }
    if (row?.section === "needs") lastNeed.current = Math.max(0, needs.indexOf(row));
    setSelKey(row?.key ?? null); setOpened(o ?? row?.open ?? null); if (!wide) setNarrowOpen(true);
  };
  useEffect(() => {
    if (!jump) return;
    const fix = w.prs.find(p => p.snapshot?.state === "OPEN" && prTone(p) === "danger");
    const row = jump.to === "needs" ? needs[0] : fix ? index.rows.find(r => r.open.kind === "stack" && r.open.stack === fix.stack) ?? index.rows.find(r => r.open.kind === "pr" && r.open.key === fix.key) : null;
    if (row) pick(row, jump.to === "fix" && fix ? { kind: "pr", key: fix.key } : undefined);
  }, [jump?.at]); // eslint-disable-line react-hooks/exhaustive-deps
  // A chat card's tap (invariant 195): its question's row, its card's row, or an Earlier card alone in the reader.
  // The cards' read can land after the view opens: an unlisted card shows alone and the target waits for its row.
  const viewAt = useViewAt(w.id);
  const viewAtKey = viewAt ? viewAtRow(viewAt.at, index.rows.map(r => r.key)) : null;
  useEffect(() => {
    if (!viewAt) return;
    const row = viewAtKey ? byKey.get(viewAtKey) ?? null : null;
    if (row) { pick(row); takeViewAt(w.id, viewAt); }
    else if (viewAt.at.kind === "card") pick(null, { kind: "card", id: viewAt.at.id });
  }, [viewAt, viewAtKey]); // eslint-disable-line react-hooks/exhaustive-deps
  const at = sel ? index.rows.indexOf(sel) : -1;
  const step = (d: number) => { const next = index.rows[Math.max(0, Math.min(index.rows.length - 1, (at < 0 ? (d > 0 ? -1 : 0) : at) + d))]; if (next) pick(next, undefined, "step"); };
  // Keys (web): outside text fields. j/k and ↑/↓ walk the rows, Enter or → enter the reader, a–e pick an option,
  // ⌘↵ sends, Esc or ← go back to the index (shared/view-r.ts keyIntent).
  useEffect(() => {
    if (Platform.OS !== "web") return;
    type Key = { key: string; metaKey: boolean; ctrlKey: boolean; altKey: boolean; shiftKey: boolean; target: unknown; defaultPrevented?: boolean; preventDefault(): void };
    type El = { tagName?: string; isContentEditable?: boolean; closest?(q: string): El | null; querySelector?(q: string): El | null; querySelectorAll?(q: string): ArrayLike<El>; focus?(o?: { focusVisible?: boolean }): void; click?(): void; getAttribute?(n: string): string | null };
    const doc = (globalThis as { document?: { addEventListener(t: string, f: (e: Key) => void, capture?: boolean): void; removeEventListener(t: string, f: (e: Key) => void, capture?: boolean): void; activeElement?: El | null; querySelector?(q: string): El | null } }).document; if (!doc) return;
    const root = () => doc.querySelector?.(`[data-testid="follow-up-reader"]`) ?? null;
    const onRow = (el: El | null) => !!el?.closest?.(`[data-testid="follow-up-index"]`) && el?.getAttribute?.("aria-selected") != null;
    const intoReader = () => {
      if (!wide && !narrowOpen && sel) setNarrowOpen(true);
      // After the pick re-renders the reader: its first control, a question's first option before anything else.
      setTimeout(() => {
        const rr = root();
        const first = rr?.querySelector?.(`[role="radio"]`) ?? rr?.querySelector?.(`button, [role="button"], [role="link"], textarea, input`);
        first?.focus?.({ focusVisible: true }); // a key moved it: ring it as keyboard focus
      }, 60);
    };
    // Enter on an index row, read on the way down: the row's Pressable stops the key (its press selects the row), so
    // the bubbling listener below never sees it (keys-reach-the-reader).
    const down = (e: Key) => {
      if (e.key !== "Enter" || e.metaKey || e.ctrlKey || e.altKey || e.shiftKey) return;
      // A "N subagents" row folds its tree; it has nothing to read.
      const el = e.target as El | null;
      if (onRow(el) && el?.getAttribute?.("aria-expanded") == null) intoReader();
    };
    const on = (e: Key) => {
      if (e.defaultPrevented) return;
      const el = e.target as El | null;
      const typing = !!el && (el.tagName === "INPUT" || el.tagName === "TEXTAREA" || !!el.isContentEditable);
      const inReader = !!el?.closest?.(`[data-testid="follow-up-reader"]`);
      const intent = keyIntent({ key: e.key, meta: e.metaKey, ctrl: e.ctrlKey, alt: e.altKey, shift: e.shiftKey, typing, inReader, narrowOpen: !wide && narrowOpen, question: open.kind === "need" && open.item.kind === "question" });
      if (!intent) return;
      const r = root();
      if (intent.kind === "step") { e.preventDefault(); step(intent.by); }
      else if (intent.kind === "enter") {
        // Only from an index row (its press selects it first) or from nothing focused; a section header's Enter folds.
        // A row's Enter never bubbles this far (its Pressable takes it as the press): `down` reads that one.
        const nothing = !el || el.tagName === "BODY";
        if (nothing) { e.preventDefault(); intoReader(); }
        else if (onRow(el) && e.key !== "Enter") intoReader();
      } else if (intent.kind === "option") {
        const radios = Array.from(r?.querySelectorAll?.(`[role="radio"]`) ?? []);
        const hit = radios.find(x => (x.getAttribute?.("aria-label") ?? "").startsWith(`${intent.letter}. `));
        if (hit) { e.preventDefault(); hit.click?.(); hit.focus?.({ focusVisible: true }); }
      } else if (intent.kind === "send") {
        const send = Array.from(r?.querySelectorAll?.(`[role="button"], button`) ?? []).find(x => /^Send/.test(x.getAttribute?.("aria-label") ?? ""));
        if (send?.click) { e.preventDefault(); send.click(); }
      } else if (intent.kind === "back") {
        e.preventDefault();
        if (!wide && narrowOpen) setNarrowOpen(false);
        else doc.querySelector?.(`[data-testid="follow-up-index"] [aria-selected="true"]`)?.focus?.();
      }
    };
    doc.addEventListener("keydown", down, true); doc.addEventListener("keydown", on);
    return () => { doc.removeEventListener("keydown", down, true); doc.removeEventListener("keydown", on); };
  });
  const advance = () => { const i = needs.findIndex(r => r.key === sel?.key); const next = needs[i + 1] ?? needs[i - 1] ?? null; lastNeed.current = Math.max(0, i); if (next) pick(next); else { setSelKey(null); setOpened({ kind: "overview" }); } };
  const sectionRows = sel ? index.rows.filter(r => r.section === sel!.section) : [];
  const reader = <View ref={readerRef} testID="follow-up-reader" style={{ flex: 1, minWidth: 0, minHeight: 0, backgroundColor: c.surface0 }}>
    <Reader key={sel?.key ?? openKey(open)} open={open} workspace={w} theme={theme} compact={compact} now={now} place={place} wide={wide} rows={rows} cards={index.cards} linked={index.linked}
      openAgent={openAgent} browserReady={browserReady} parts={parts} onAnswered={advance} onPick={(o) => { const r = index.rows.find(x => openKey(x.open) === openKey(o)) ?? null; pick(r, o); }}
      nav={!wide ? { back: () => setNarrowOpen(false), prev: at > 0 ? () => step(-1) : null, next: at < index.rows.length - 1 ? () => step(1) : null, where: sel && SECTION_LABEL[sel.section] ? `${SECTION_LABEL[sel.section]} · ${sectionRows.indexOf(sel) + 1} of ${sectionRows.length}` : "Overview" } : null}
      position={sel?.section === "needs" && needs.length > 1 && needs.includes(sel) ? { at: needs.indexOf(sel) + 1, of: needs.length, prev: needs.indexOf(sel) > 0 ? () => pick(needs[needs.indexOf(sel!) - 1]!) : null, next: needs.indexOf(sel) < needs.length - 1 ? () => pick(needs[needs.indexOf(sel!) + 1]!) : null } : null} />
  </View>;
  const list = <IndexList index={index} selected={sel?.key ?? null} theme={theme} compact={compact} onPick={r => pick(r)} wide={wide} openAll={() => pick(null, { kind: "prs-all" })} onChip={onChip} />;
  if (wide) return <View testID="follow-up-view-r" style={{ flex: 1, minHeight: 0 }}>
    {place !== "panel" && top}
    {header}
    <View style={{ flex: 1, minHeight: 0, flexDirection: "row" }}>
      <View testID="follow-up-index" style={{ width: INDEX_W(width), flexShrink: 0, borderRightWidth: 1, borderRightColor: c.border, backgroundColor: c.surface0 }}>
        <ScrollView style={{ flex: 1 }} contentContainerStyle={{ paddingBottom: 16 }}>{list}</ScrollView>
      </View>
      {reader}
    </View>
  </View>;
  return <View testID="follow-up-view-r" style={{ flex: 1, minHeight: 0 }}>
    {(!compact || place !== "panel") && top}
    {narrowOpen ? <View style={{ flex: 1, minHeight: 0 }}>{header}{reader}</View>
      : <ScrollView style={{ flex: 1 }} contentContainerStyle={{ paddingBottom: 24 }}><View testID="follow-up-index">{header}{list}</View></ScrollView>}
  </View>;
}

/** An agent's subagents, read when its "N subagents" row is open (follow.agent-tree; never a wake). */
function useAgentTrees(ids: readonly string[]) {
  const read = useRpc(agentTreeRpc);
  const [trees, setTrees] = useState<Record<string, { nodes: AgentTreeNode[]; more: number } | "loading" | "error">>({});
  const key = ids.join(",");
  useEffect(() => {
    let live = true;
    for (const id of ids) {
      setTrees(prev => prev[id] && prev[id] !== "error" ? prev : { ...prev, [id]: "loading" });
      read({ agentId: id }).then(t => { if (live) setTrees(prev => ({ ...prev, [id]: t })); }, () => { if (live) setTrees(prev => ({ ...prev, [id]: "error" })); });
    }
    return () => { live = false; };
  }, [key]); // eslint-disable-line react-hooks/exhaustive-deps
  return trees;
}

/** Every row of the index, in the fixed section order. */
function useIndexRows(w: Workspace, theme: Theme, now: number, inboxRows: readonly InboxRow[], wide: boolean, parts: ReaderParts, openSubs: readonly string[]) {
  const c = theme.colors;
  const on = useCardsOn();
  const data = useCards(w.id, on ? w.shownCards : undefined, on);
  const linked = useLinked(w.id);
  const trees = useAgentTrees(openSubs);
  const order = useRef<string[] | null>(null);
  const asked = useMemo(() => pointedCards(w.questions), [w.questions]);
  const out: Row[] = [];
  // The goal: what the workspace is for; it opens the overview at any time.
  if (w.goal?.trim()) out.push({ key: "goal", section: "goal", icon: "Target", color: c.foregroundMuted, title: w.goal.trim(), muted: true, open: { kind: "overview" }, a11y: `Goal: ${w.goal.trim()}. Opens the overview` });
  // Needs you: pending permissions, the main agent's open brief, then one row per item in Needs you's own order.
  // One row per needsEntries entry (invariant 224, one-needs-you-count): every Needs-you number counts these rows.
  const entries = needsEntries(needsYou(w, now), needsExtra(w, parts));
  // One icon and colour per kind, Home's (needLook): a Review never wears a question's glyph.
  const glyph = (e: Parameters<typeof needLook>[0]): [string, string] => { const l = needLook(e); return [l.icon, l.key === "merge" ? readable(c.statusSuccess, c) : headlineColor(l.tone, c)]; };
  for (const e of entries) {
    if (e.kind === "permissions") { out.push({ key: "permissions", section: "needs", icon: "ShieldQuestion", color: c.statusWarning, title: e.count === 1 ? "An agent asks to run a tool" : `${e.count} agents ask to run a tool`, meta: "allow or deny", open: { kind: "permissions" } }); continue; }
    if (e.kind === "brief") { const [icon, color] = glyph(e); out.push({ key: "brief", section: "needs", icon, color, title: parts.brief!.title, meta: needLook(e).word.toLowerCase(), open: { kind: "brief" } }); continue; }
    const n = e.item;
    const [icon, color] = glyph(e);
    // A send names the PRs its repairs are about, so "1 to fix" and "2 repairs" can be told apart.
    const batch = n.kind === "send" ? w.batches.find(b => b.id === n.batchId) : null;
    const about = batch ? [...new Set(batch.tasks.map(t => t.target.includes("#") ? `#${t.target.split("#").pop()}` : null).filter(Boolean))].join(", ") : "";
    // The Done check is not a repair send: it reads as its card does and never says Auto-send will send it.
    const title = n.kind === "send" && !n.finish ? `Send ${n.what}${about ? ` · ${about}` : ""}` : drawn(n).title;
    const meta = n.kind === "question" ? (n.state === "stopped" ? "stopped" : null) : n.kind === "merge" ? (title.includes(`#${n.number}`) ? null : `#${n.number}`) : n.kind === "send" ? (w.enable_auto_sends && !n.finish ? "auto" : null) : null;
    out.push({ key: `need:${n.key}`, section: "needs", icon, color, title, meta, metaColor: n.kind === "question" && n.state === "stopped" ? readable(c.statusWarning, c) : undefined, open: { kind: "need", item: n }, chips: needChips(e, w) });
  }
  // Agents: one row each, main first, with what it is doing now; its subagents fold under it as a tree.
  const byAgent = new Map(inboxRows.map(r => [r.agentId, r]));
  for (const n of workspaceNow(w, inboxRows, now).filter(n => n.role === "main" || n.state.kind !== "closed")) {
    const who = n.role === "main" ? "Main agent" : byAgent.get(n.agentId)?.title?.trim() || w.taskAgents?.[n.agentId]?.title?.trim() || "Another agent";
    const running = n.state.kind === "working" || n.state.kind === "compacting";
    out.push({ key: `agent:${n.agentId}`, section: "agents", icon: running ? "LoaderCircle" : "Bot", color: running ? runningColor(c) : c.foregroundMuted, title: who,
      meta: (n.work?.text && n.work.text !== who ? n.work.text : null) ?? (n.state.text ? lowerLead(n.state.text) : null), open: { kind: "agent", id: n.agentId } });
    const subs = byAgent.get(n.agentId)?.subagents ?? 0;
    if (!subs) continue;
    const expanded = openSubs.includes(n.agentId);
    const tree = trees[n.agentId];
    out.push({ key: `subagents:${n.agentId}`, section: "agents", icon: expanded ? "ChevronDown" : "ChevronRight", color: c.foregroundMuted, title: `${subs} subagent${subs === 1 ? "" : "s"}`, depth: 1, expanded,
      meta: expanded && tree === "loading" ? "loading" : expanded && tree === "error" ? "couldn't load" : null, open: { kind: "subagents", id: n.agentId }, a11y: `${subs} subagent${subs === 1 ? "" : "s"} of ${who}` });
    if (expanded && tree && typeof tree === "object") {
      for (const node of tree.nodes) {
        const busy = node.status === "running" || node.status === "initializing";
        out.push({ key: `agent:${node.agentId}`, section: "agents", icon: busy ? "LoaderCircle" : "Bot", color: busy ? runningColor(c) : c.foregroundMuted, title: node.title ?? "Subagent", depth: node.depth + 1,
          meta: nodeLine(node, now), open: { kind: "agent", id: node.agentId, node } });
      }
      if (tree.more) out.push({ key: `subagents-more:${n.agentId}`, section: "agents", icon: "Ellipsis", color: c.foregroundMuted, title: `${tree.more} more`, depth: 2, open: { kind: "agent", id: n.agentId } });
    }
  }
  // Pull requests: one row per stack, one per PR outside a stack (shared/view-r.ts stackRows).
  for (const s of stackRows(w.prs)) {
    if (s.kind === "lone") {
      const p = s.pr; const tone = prTone(p); const st = prWord(compactPrStatus(p).label);
      out.push({ key: `pr:${p.key}`, section: "prs", icon: tone === "merged" ? "GitMerge" : tone === "draft" ? "GitPullRequestDraft" : "GitPullRequest", color: toneColor(c, tone), title: p.snapshot?.title ?? `#${p.number}`,
        meta: st, metaColor: tone === "danger" || tone === "warning" || tone === "approved" ? toneColor(c, tone) : undefined, a11y: `#${p.number} ${p.snapshot?.title ?? ""}, ${st}`, open: { kind: "pr", key: p.key } });
    } else {
      const tone = s.worst;
      out.push({ key: `stack:${s.stack}`, section: "prs", icon: "Layers", color: toneColor(c, tone), title: s.stack, meta: s.words, metaColor: tone === "danger" || tone === "warning" ? toneColor(c, tone) : undefined,
        a11y: `Stack ${s.stack}, ${s.words}`, open: { kind: "stack", stack: s.stack } });
    }
  }
  // Spec and linked: the spec, then three linked items, then "N more".
  if (w.spec?.url) out.push({ key: "spec", section: "links", icon: "FileText", color: c.foreground, title: w.spec.title || "Spec", meta: "spec", open: { kind: "spec" } });
  const items = (linked.data?.items ?? []).filter(i => !(w.spec?.url && i.url === w.spec.url) && i.origin !== "spec");
  for (const i of items.slice(0, LINKS_SHOWN)) out.push({ key: `link:${i.key}`, section: "links", icon: `kind:${i.kind}`, color: c.foregroundMuted, title: i.title ?? i.key, open: { kind: "link", key: i.key } });
  if (items.length > LINKS_SHOWN) out.push({ key: "links-all", section: "links", icon: "Ellipsis", color: c.foregroundMuted, title: `${items.length - LINKS_SHOWN} more`, open: { kind: "links-all" } });
  // Tasks: the open ones a row each; done ones fold into one row.
  const tasks = followUpObligations(w);
  const doneTasks = tasks.filter(o => o.status === "done" || o.status === "waived");
  for (const o of tasks.filter(o => !doneTasks.includes(o))) {
    const after = o.afterPrs.map(k => `#${k.split("#").pop()}`).join(", ");
    out.push({ key: `task:${o.id}`, section: "tasks", icon: o.status === "blocked" ? "CircleAlert" : "Circle", color: o.status === "blocked" ? c.statusWarning : c.foregroundMuted, title: o.title, meta: after ? `after ${after}` : statusWord(o.status).toLowerCase(), open: { kind: "task", id: o.id } });
  }
  if (doneTasks.length) out.push({ key: "tasks-done", section: "tasks", icon: "CircleCheck", color: readable(c.statusSuccess, c), title: `${doneTasks.length} done`, open: { kind: "tasks-done" } });
  // Cards: the current ones a line each (the existing card rules: an old card starts folded), older ones in one Earlier row.
  let cards: { current: ViewCard[]; earlier: ViewCard[]; byId: Map<string, ViewCard> } = { current: [], earlier: [], byId: new Map() };
  if (on && data.cards.length) {
    order.current = stableOrder(order.current, data.cards);
    const rank = new Map(order.current.map((id, i) => [id, i]));
    const sorted = [...data.cards].sort((a, b) => (rank.get(a.id) ?? 0) - (rank.get(b.id) ?? 0));
    const earlier = sorted.filter(x => !asked.has(x.id) && startsFolded(x, now));
    cards = { byId: new Map(data.cards.map(x => [x.id, x])), current: sorted.filter(x => !earlier.includes(x)), earlier };
    for (const card of cards.current) out.push({ key: `card:${card.id}`, section: "cards", icon: cardGlyph(card), color: c.foregroundMuted, title: card.title,
      meta: card.freshness.kind === "live" ? "live" : freshLabel(card.freshness.kind, card.freshness.label, card.updatedAt, now).replace(/^Updated /, ""), metaColor: card.freshness.kind === "live" ? readable(c.statusSuccess, c) : undefined, open: { kind: "card", id: card.id } });
    if (cards.earlier.length) out.push({ key: "earlier", section: "cards", icon: "History", color: c.foregroundMuted, title: "Earlier", meta: String(cards.earlier.length), open: { kind: "earlier" } });
  }
  const sections = indexSections(wide);
  const rank = (r: Row) => sections.indexOf(r.section);
  const sorted = out.map((r, i) => [r, i] as const).sort((a, b) => rank(a[0]) - rank(b[0]) || a[1] - b[1]).map(x => x[0]);
  return { all: sorted, rows: sorted, cards, linked: items, sections, summary: (s: IndexSection) => sectionSummary(s, w, now, { rows: inboxRows, cards: cards.current, links: items.length + (w.spec?.url ? 1 : 0), needs: needsYou(w, now), ...needsExtra(w, parts), tasks }) };
}

type Index = ReturnType<typeof useIndexRows>;

/** The index: the sections in order, each folding from its header; a folded one is left out of j/k too. */
function IndexList({ index, selected, theme, compact, onPick, wide, openAll, onChip }: { index: Index; selected: string | null; theme: Theme; compact: boolean; onPick: (r: Row) => void; wide: boolean; openAll: () => void; onChip: OnChip }) {
  return <View accessibilityRole="list" style={{ paddingTop: wide ? 4 : 0 }}>
    {index.sections.map(s => <IndexSectionBlock key={s} section={s} index={index} selected={selected} theme={theme} compact={compact} onPick={onPick} wide={wide} openAll={openAll} onChip={onChip} />)}
  </View>;
}

function IndexSectionBlock({ section: s, index, selected, theme, compact, onPick, wide, openAll, onChip }: { section: IndexSection; index: Index; selected: string | null; theme: Theme; compact: boolean; onPick: (r: Row) => void; wide: boolean; openAll: () => void; onChip: OnChip }) {
  const c = theme.colors; const t = text(c, compact);
  // Remembered per device (invariant 132's one fold); Needs you starts open, as every section does.
  const fold = useFold(`view-r.${s}`, true);
  const rows = index.rows.filter(r => r.section === s);
  if (!rows.length && s !== "needs") return null;
  const label = SECTION_LABEL[s];
  const sum = label ? index.summary(s) : null;
  const pad = compact ? 16 : 14;
  return <View style={{ marginTop: s === "goal" ? (compact ? 8 : 6) : compact ? 14 : 10 }}>
    {!!label && <View style={{ flexDirection: "row", alignItems: "center" }}>
      <Pressable accessibilityRole="button" accessibilityState={{ expanded: fold.open }} aria-expanded={fold.open} accessibilityLabel={`${label}${sum ? `, ${sum.count}${sum.state ? `, ${sum.state}` : ""}` : ""}`} onPress={fold.toggle}
        style={state => ({ ...focusRing((state as { focused?: boolean }).focused, c, true), flex: 1, minWidth: 0, flexDirection: "row", alignItems: "center", gap: 6, paddingLeft: pad, paddingRight: 8, minHeight: compact ? 40 : 26, borderRadius: 6,
          backgroundColor: (state as { hovered?: boolean }).hovered ? c.surface1 : "transparent" })}>
        <Icon name={fold.open ? "ChevronDown" : "ChevronRight"} size={12} color={c.foregroundMuted} />
        <Text accessibilityRole="header" style={t.section}>{label}</Text>
        {!!sum?.count && <Text style={[t.section, { color: s === "needs" ? readable(c.statusWarning, c) : c.foregroundMuted }]}>{sum.count}</Text>}
        {/* Folded, the header still says the most urgent thing in it. */}
        {!fold.open && !!sum?.state && <Text numberOfLines={1} style={[t.small, { flexShrink: 1, color: sum.tone === "danger" ? c.statusDanger : sum.tone === "warning" ? readable(c.statusWarning, c) : c.foregroundMuted }]}>{sum.state}</Text>}
      </Pressable>
      {s === "prs" && fold.open && <Pressable accessibilityRole="button" accessibilityLabel="All pull requests, in the reader" onPress={openAll}
        style={state => ({ ...focusRing((state as { focused?: boolean }).focused, c, true), paddingHorizontal: 8, minHeight: compact ? 40 : 26, justifyContent: "center", borderRadius: 6, marginRight: compact ? 8 : 6, backgroundColor: (state as { hovered?: boolean }).hovered ? c.surface1 : "transparent" })}>
        <Text style={[t.small, { color: c.foreground }]}>All</Text>
      </Pressable>}
    </View>}
    {fold.open && !rows.length && <Text style={[t.meta, { paddingHorizontal: pad, paddingVertical: 6 }]}>Nothing needs you right now</Text>}
    {fold.open && rows.map(r => <IndexRow key={r.key} row={r} selected={selected === r.key} theme={theme} compact={compact} lines={r.muted || (!wide && r.section === "needs") ? 2 : 1} onPress={() => onPick(r)} onChip={onChip} />)}
  </View>;
}

function RowGlyph({ icon, color, size, theme }: { icon: string; color: string; size: number; theme: Theme }) {
  if (icon.startsWith("kind:")) return <LinkedGlyph glyph={{ type: "kind", kind: icon.slice(5) as never }} colors={theme.colors} size={size} />;
  return <Icon name={icon} size={size} color={color} />;
}

function IndexRow({ row: r, selected, theme, compact, lines = 1, onPress, onChip }: { row: Row; selected: boolean; theme: Theme; compact: boolean; lines?: number; onPress: () => void; onChip?: OnChip }) {
  const c = theme.colors;
  const indent = (r.depth ?? 0) * 14;
  // One per question, so the held line keys on the row (workspaceId null), never on the workspace.
  const chipRow = useMemo<ChipRow | null>(() => r.chips && onChip ? { key: r.key, workspaceId: null, chips: r.chips } : null, [r.key, r.chips, onChip]);
  const shownLines = chipRow ? Math.max(lines, 2) : lines;
  return <Pressable accessibilityRole="button" accessibilityState={{ selected, ...(r.expanded !== undefined ? { expanded: r.expanded } : {}) }} aria-selected={selected} accessibilityLabel={r.a11y ?? [r.title, r.meta].filter(Boolean).join(", ")} onPress={onPress}
    style={state => ({ ...focusRing((state as { focused?: boolean }).focused, c, true), flexDirection: "row", alignItems: shownLines > 1 ? "flex-start" : "center", gap: 9, marginHorizontal: compact ? 8 : 6, paddingLeft: 8 + indent, paddingRight: 8,
      paddingVertical: shownLines > 1 ? (compact ? 10 : 6) : 0, minHeight: compact ? 44 : 30, borderRadius: 6, backgroundColor: selected ? c.surface2 : state.pressed ? c.surface2 : (state as { hovered?: boolean }).hovered ? c.surface1 : "transparent" })}>
    {/* A subagent's tree line: a thin rule down the left, so the nesting reads without a box. */}
    {!!r.depth && <View style={{ position: "absolute", left: 8 + indent - 8, top: 0, bottom: 0, width: 1, backgroundColor: c.border }} />}
    <View style={{ width: 16, alignItems: "center", paddingTop: shownLines > 1 ? (compact ? 3 : 2) : 0 }}><RowGlyph icon={r.icon} color={r.color} size={14} theme={theme} /></View>
    {chipRow ? <View style={{ flex: 1, minWidth: 0 }}>
      <RichText plain numberOfLines={lines} style={{ color: c.foreground, fontSize: compact ? 15 : 13, lineHeight: compact ? 20 : 18, fontWeight: selected ? "600" : "400" }}>{r.title}</RichText>
      <ChipLine s={chipRow} theme={theme} layout={compact ? "touch" : "dense"} onChip={onChip!} top={compact ? 8 : 5} />
    </View>
    : <RichText plain numberOfLines={lines} style={{ flex: 1, minWidth: 0, color: r.muted || r.open.kind === "subagents" ? c.foregroundMuted : c.foreground, fontSize: compact ? 15 : 13, lineHeight: compact ? 20 : 18, fontWeight: selected ? "600" : "400" }}>{r.title}</RichText>}
    {!!r.meta && <Text numberOfLines={1} style={{ flexShrink: 0, maxWidth: "46%", color: r.metaColor ?? c.foregroundMuted, fontSize: compact ? 13 : 12, lineHeight: 16, fontVariant: ["tabular-nums"] }}>{r.meta}</Text>}
  </Pressable>;
}

function Reader({ open, workspace: w, theme, compact, now, place, wide, rows, cards, linked, openAgent, browserReady, parts, onAnswered, onPick, nav, position }: {
  open: Open; workspace: Workspace; theme: Theme; compact: boolean; now: number; place: ViewPlace; wide: boolean; rows: readonly InboxRow[];
  cards: Index["cards"]; linked: Index["linked"]; openAgent?: (id: string) => void; browserReady: boolean; parts: ReaderParts;
  onAnswered: () => void; onPick: (o: Open) => void;
  nav: { back: () => void; prev: (() => void) | null; next: (() => void) | null; where: string } | null;
  position: { at: number; of: number; prev: (() => void) | null; next: (() => void) | null } | null;
}) {
  const c = theme.colors; const t = text(c, compact);
  const paseo = usePaseo();
  const pad = compact ? 16 : 28;
  const beside = place === "panel";
  const [replying, setReplying] = useState(false);
  const bigTitle = compact ? t.title : { color: c.foreground, fontSize: 18, lineHeight: 25, fontWeight: "600" as const };
  // The reply box under agent, PR and card items; never under a question (one text box at a time), never beside the chat.
  const reply = (agentId: string, about: string | null, name = "the main agent") => beside ? null : <View style={{ marginTop: 20, marginHorizontal: -14 }}>
    <ReplyBox theme={theme} compact={compact} agentName={name} hint={null} placeholder={`Reply to ${name}`} target={{ kind: "agent", agentId }} docked={false}
      onSend={async (words, images) => { await paseo.agents.ref(agentId).send(about ? `About ${about}: ${words}` : words, images?.length ? { images } : undefined); }} />
  </View>;
  const head = (icon: string, color: string, title: string, meta?: ReactNode) => <View style={{ gap: 4, marginBottom: 14 }}>
    <View style={{ flexDirection: "row", alignItems: "flex-start", gap: 10 }}>
      <View style={{ paddingTop: compact ? 4 : 3 }}><RowGlyph icon={icon} color={color} size={16} theme={theme} /></View>
      <RichText plain style={[bigTitle, { flex: 1, minWidth: 0 }]}>{title}</RichText>
      {position && !nav && <View style={{ flexDirection: "row", alignItems: "center", gap: 2, flexShrink: 0 }}>
        <Text style={[t.meta, { marginRight: 4 }]}>{position.at} of {position.of}</Text>
        <IconButton icon="ChevronUp" label="Previous" tooltip disabled={!position.prev} onPress={() => position.prev?.()} theme={theme} compact={compact} />
        <IconButton icon="ChevronDown" label="Next" tooltip disabled={!position.next} onPress={() => position.next?.()} theme={theme} compact={compact} />
      </View>}
    </View>
    {meta ? <View style={{ paddingLeft: 26 }}>{typeof meta === "string" ? <Text style={t.meta}>{meta}</Text> : meta}</View> : null}
  </View>;
  let body: ReactNode = null;
  switch (open.kind) {
    case "need": {
      const n = open.item;
      // A brief folded into this row (the question it points at, the Send or reviewers row it rides on) keeps its words
      // here: its ask and context under the row's head (one-ask-reads-the-same-everywhere).
      const carried = parts.brief && needsEntries(needsYou(w, now), needsExtra(w, parts)).some(e => e.kind === "item" && e.item.key === n.key && e.withBrief);
      const said = carried ? parts.brief!.ask as { ask?: string; context?: string | null } : null;
      const briefWords = said && (said.ask || said.context) ? <View testID="follow-up-r-folded-brief" style={{ gap: 4, marginBottom: 14, paddingLeft: 26 }}>
        {!!said.ask && n.kind !== "question" && <RichText selectable style={[t.body, { color: c.foreground }]}>{said.ask}</RichText>}
        {!!said.context && <RichText selectable style={[t.body, { color: c.foregroundMuted }]}>{said.context}</RichText>}
      </View> : null;
      if (n.kind === "question") {
        const q = (w.questions ?? []).find(x => x.id === n.questionId);
        body = q ? <>{head("MessageCircleQuestion", c.statusWarning, `${q.id} · ${q.title}`)}{briefWords}
          <CardOpenContext.Provider value={id => onPick({ kind: "card", id, from: open })}>
            <QuestionBody key={q.id} workspace={w} question={q} theme={theme} compact={compact} now={now} openAgent={openAgent} onAnswered={onAnswered} dismissAt="foot"
              split={wide} footSticky={!wide} footExtra={wide ? null : <View style={{ gap: 8 }}>
                {/* Later leaves it in Needs you and opens the next ask; Reply writes to the agent that asked. */}
                <View style={{ flexDirection: "row", gap: 8 }}>
                  {position?.next && <View style={{ flex: 1 }}><Button theme={theme} compact={compact} grow kind="ghost" icon="ArrowRight" title="Later" accessibilityLabel={`Leave ${q.id} for later and open the next ask`} onPress={() => position.next?.()} /></View>}
                  {!beside && <View style={{ flex: 1 }}><Button theme={theme} compact={compact} grow kind="ghost" icon="Reply" title="Reply" accessibilityLabel={`Reply to the agent that asked ${q.id}`} onPress={() => setReplying(v => !v)} /></View>}
                </View>
                {replying && reply(q.askedBy ?? w.mainAgentId, q.id, q.askedBy && q.askedBy !== w.mainAgentId ? "the agent" : "the main agent")}
              </View>} />
          </CardOpenContext.Provider>
        </> : null;
      } else if (n.kind === "merge" || n.kind === "reviewers") {
        body = <>{head(n.kind === "merge" ? "GitMerge" : "Users", n.kind === "merge" ? readable(c.statusSuccess, c) : c.statusWarning, n.title, n.detail)}{briefWords}
          <PrDetail workspace={w} prKey={n.prKey} intent={n.kind === "merge" ? "merge" : "reviewers"} theme={theme} compact={compact} browserReady={browserReady} />
          {reply(w.mainAgentId, `#${n.number}`)}</>;
      } else if (n.kind === "send" && !n.finish) {
        // The index row's glyph and colour (needLook): one ask wears one icon in the row and the reader.
        const l = needLook({ kind: "item", item: n });
        body = <>{head(l.icon, headlineColor(l.tone, c), `Send ${n.what}`, n.blocker ?? (w.enable_auto_sends ? "Auto-send is on: it goes when the agent is idle." : "Auto-send is off: it waits for your Send."))}{briefWords}
          <View style={{ marginHorizontal: compact ? -16 : -12 }}>{parts.messages}</View>
          {failingPrs(w).map(p => <View key={p.key} style={{ marginTop: 18, paddingTop: 16, borderTopWidth: 1, borderTopColor: c.border }}>
            <PrDetail workspace={w} prKey={p.key} intent={null} theme={theme} compact={compact} browserReady={browserReady} />
          </View>)}</>;
      } else {
        // Every other ask (a hold, a retry, a stuck run, a check, the Done check…) is Needs you's own row, with its own actions.
        body = <View style={{ marginHorizontal: compact ? -16 : -12 }}><NeedsYouList workspace={w} theme={theme} compact={compact} now={now} rows={[n]} actions={{ openAgent, openPr: key => onPick({ kind: "pr", key }), openQuestion: () => undefined }} /></View>;
      }
      break;
    }
    case "brief": body = parts.brief ? <>{(() => { const l = needLook({ kind: "brief", briefKind: (parts.brief.ask.kind as never) ?? null }); return head(l.icon, headlineColor(l.tone, c), parts.brief.title); })()}<View style={{ marginHorizontal: compact ? -16 : -12 }}>{parts.brief.card}</View></> : null; break;
    case "permissions": body = <>{head("ShieldQuestion", c.statusWarning, "Allow or deny", "An agent waits for your answer before it runs the tool.")}<View style={{ marginHorizontal: compact ? -16 : -12 }}>{parts.permissions}</View></>; break;
    case "pr": {
      const p = w.prs.find(x => x.key === open.key);
      body = p ? <>
        <PrDetail workspace={w} prKey={p.key} intent={null} theme={theme} compact={compact} browserReady={browserReady} />
        {repairing(p) && <PrRepairs w={w} prKey={p.key} now={now} theme={theme} compact={compact} onPick={onPick} />}
      </> : <Text style={t.meta}>This PR is no longer tracked here.</Text>;
      break;
    }
    case "stack": {
      const prs = stackOrder(w.prs.filter(p => p.stack === open.stack));
      body = <>{head("Layers", c.foreground, open.stack, `${prs.length} PRs, base to top`)}<StackLadder w={w} prs={prs} now={now} theme={theme} compact={compact} onPick={onPick} /></>;
      break;
    }
    case "prs-all": {
      const groups = stackRows(w.prs);
      body = <>{head("GitPullRequest", c.foreground, "All pull requests", allWords(w.prs.length, groups))}
        {groups.map(g => <View key={g.kind === "lone" ? g.pr.key : g.stack} style={{ marginBottom: 18 }}>
          {g.kind === "stack" ? <AllStack w={w} stack={g.stack} words={g.words} now={now} theme={theme} compact={compact} onPick={onPick} />
            : <StackLadder w={w} prs={[g.pr]} now={now} theme={theme} compact={compact} onPick={onPick} />}
        </View>)}</>;
      break;
    }
    case "card": case "earlier": {
      if (open.kind === "earlier") {
        body = <>{head("History", c.foregroundMuted, "Earlier", "Older cards. Open one to read it whole.")}
          {cards.earlier.map(x => <Pressable key={x.id} accessibilityRole="button" onPress={() => onPick({ kind: "card", id: x.id })}
            style={s => ({ flexDirection: "row", alignItems: "center", gap: 10, paddingVertical: 10, paddingHorizontal: 8, borderRadius: 6, backgroundColor: (s as { hovered?: boolean }).hovered ? c.surface1 : "transparent" })}>
            <Icon name={cardGlyph(x)} size={14} color={c.foregroundMuted} />
            <View style={{ flex: 1, minWidth: 0 }}><RichText plain numberOfLines={1} style={t.label}>{x.title}</RichText>{!!x.summary && <RichText plain numberOfLines={1} style={t.small}>{x.summary}</RichText>}</View>
            <Text style={t.small}>{ago(x.updatedAt, now)}</Text>
          </Pressable>)}</>;
        break;
      }
      const card = cards.byId.get(open.id);
      const from = open.from?.kind === "need" && open.from.item.kind === "question" ? open.from : null;
      body = card ? <>
        {from && <BackTo label={`Back to ${from.item.kind === "question" ? from.item.questionId : "the ask"}`} theme={theme} compact={compact} onPress={() => onPick(from)} />}
        <View style={{ marginHorizontal: compact ? -16 : 0 }}><ShownCard card={card} workspace={w} theme={theme} compact={compact} now={now} place="large" openQuestion={id => { const it = needsYou(w, now).find(x => x.kind === "question" && x.questionId === id); if (it) onPick({ kind: "need", item: it }); }} /></View>
        {reply(card.by, `"${card.title}"`, card.by === w.mainAgentId ? "the main agent" : card.byTitle?.trim() || "the agent")}
      </> : <Text style={t.meta}>This card is no longer shown.</Text>;
      break;
    }
    case "task": case "tasks-done": {
      const tasks = followUpObligations(w).filter(o => open.kind === "task" ? o.id === open.id : o.status === "done" || o.status === "waived");
      body = <>{open.kind === "tasks-done" && head("CircleCheck", readable(c.statusSuccess, c), "Done tasks")}
        {tasks.map(o => <View key={o.id} style={{ marginBottom: 16 }}>
          {open.kind === "task" ? head(o.status === "blocked" ? "CircleAlert" : "Circle", c.foregroundMuted, o.title, [statusWord(o.status), o.afterPrs.length ? `after ${o.afterPrs.map(k => `#${k.split("#").pop()}`).join(", ")} merges` : null].filter(Boolean).join(" · "))
            : <RichText plain style={t.label}>{o.title}</RichText>}
          {!!o.evidence && <RichText selectable style={[t.body, { color: c.foregroundMuted, paddingLeft: open.kind === "task" ? 26 : 0 }]}>{o.evidence}</RichText>}
        </View>)}</>;
      break;
    }
    case "spec": case "link": case "links-all": {
      const shown = open.kind === "link" ? linked.filter(i => i.key === open.key) : linked;
      body = <>{head(open.kind === "spec" ? "FileText" : "Link", c.foreground, open.kind === "spec" ? w.spec?.title || "Spec" : open.kind === "link" ? shown[0]?.title ?? "Linked" : "Spec and linked")}
        {(open.kind !== "link") && w.spec?.url && <LinkLine theme={theme} compact={compact} icon="FileText" title={w.spec.title || "Spec"} url={w.spec.url} onPress={() => w.spec?.url && openLinkQuietly(w.spec.url, { workspaceId: w.id })} />}
        {(open.kind !== "spec" ? shown : []).map(i => <LinkLine key={i.key} theme={theme} compact={compact} glyph={`kind:${i.kind}`} title={i.title ?? i.key} url={i.url ?? i.key} onPress={() => i.url && openLinkQuietly(i.url, { workspaceId: w.id })} />)}
        <View style={{ flexDirection: "row", marginTop: 12 }}><Button theme={theme} compact={compact} kind="ghost" icon="Pencil" title="Edit spec and linked" onPress={parts.editLinks} /></View></>;
      break;
    }
    case "agent": case "subagents": {
      const id = open.id;
      const n = workspaceNow(w, rows, now).find(x => x.agentId === id);
      const node = open.kind === "agent" ? open.node : undefined;
      const main = id === w.mainAgentId;
      const who = main ? "Main agent" : node?.title ?? rows.find(r => r.agentId === id)?.title?.trim() ?? w.taskAgents?.[id]?.title?.trim() ?? "Agent";
      const busy = n ? n.state.kind === "working" : node?.status === "running";
      body = <>{head(busy ? "LoaderCircle" : "Bot", busy ? runningColor(c) : c.foregroundMuted, who, node ? nodeLine(node, now) : [n?.work?.text === who ? null : n?.work?.text, n?.state.text ? lowerLead(n.state.text) : null].filter(Boolean).join(" · "))}
        <View style={{ marginHorizontal: compact ? -16 : -12 }}>
          <RecentSteps agentId={id} name={main ? "the main agent" : who} theme={theme} compact={compact} steps={wide ? 18 : 10} place={place} reply={!beside} prs={w.prs} openAgent={openAgent} />
        </View></>;
      break;
    }
    case "overview": {
      // The goal, what the work waits on, and the main agent's last words; reachable at any time from the goal row.
      const main = workspaceNow(w, rows, now).find(n => n.role === "main");
      const waiting = needsCount(needsYou(w, now), needsExtra(w, parts));
      const live = w.batches.filter(b => b.state === "pending" || b.state === "sending" || b.state === "sent" || b.state === "uncertain");
      const waits = w.prs.filter(p => p.snapshot?.state === "OPEN" && prTone(p) !== "approved").map(p => {
        const tone = prTone(p); const word = prWord(compactPrStatus(p).label);
        const batch = live.find(b => b.tasks.some(x => x.target === p.key));
        const who = batch ? (batch.state === "sent" ? "the agent is fixing it" : "queued, goes with your Send") : null;
        return { key: p.key, tone, text: `#${p.number} ${word}${who ? ` · ${who}` : ""}` };
      });
      body = <>
        <View style={{ flexDirection: "row", gap: 10, marginBottom: 6 }}>
          <View style={{ paddingTop: 4 }}><Icon name={waiting ? "CircleAlert" : "CircleCheck"} size={16} color={waiting ? c.statusWarning : readable(c.statusSuccess, c)} /></View>
          <Text style={[bigTitle, { flex: 1 }]}>{waiting ? `${waiting} ${waiting === 1 ? "thing needs" : "things need"} you` : "Nothing needs you right now"}</Text>
        </View>
        {!!w.goal?.trim() && <RichText plain style={[t.body, { paddingLeft: 26, color: c.foregroundMuted, marginBottom: 18 }]}>{w.goal.trim()}</RichText>}
        {(waits.length > 0 || !!main) && <><Text accessibilityRole="header" style={[t.section, { marginBottom: 6 }]}>Waiting on</Text>
          {main && <View style={{ flexDirection: "row", gap: 10, paddingVertical: 4 }}>
            <View style={{ paddingTop: 2 }}><Icon name={main.state.kind === "working" ? "LoaderCircle" : "Bot"} size={14} color={main.state.kind === "working" ? runningColor(c) : c.foregroundMuted} /></View>
            <Text style={[t.body, { flex: 1 }]}>The agent{main.work?.text && main.work.text !== "Main agent" ? `: ${lowerLead(main.work.text)}` : ""}{main.state.text ? ` · ${lowerLead(main.state.text)}` : ""}</Text>
          </View>}
          {waits.map(x => <Pressable key={x.key} accessibilityRole="button" onPress={() => onPick({ kind: "pr", key: x.key })} style={{ flexDirection: "row", gap: 10, paddingVertical: 4 }}>
            <View style={{ paddingTop: 2 }}><Icon name="GitPullRequest" size={14} color={toneColor(c, x.tone)} /></View>
            <Text style={[t.body, { flex: 1 }]}>{x.text}</Text>
          </Pressable>)}</>}
        {main && <><Text accessibilityRole="header" style={[t.section, { marginTop: 18, marginBottom: 2 }]}>Main agent</Text>
          <View style={{ marginHorizontal: compact ? -16 : -12 }}>
            <RecentSteps agentId={main.agentId} name="the main agent" theme={theme} compact={compact} steps={4} place={place} reply={!beside} prs={w.prs} openAgent={openAgent} />
          </View></>}
      </>;
      break;
    }
  }
  return <View style={{ flex: 1, minHeight: 0 }}>
    {nav && <View style={{ flexDirection: "row", alignItems: "center", gap: 4, paddingHorizontal: 8, minHeight: 48, borderBottomWidth: 1, borderBottomColor: c.border }}>
      <Pressable accessibilityRole="button" accessibilityLabel="Back to everything in this workspace" onPress={nav.back} style={{ flexDirection: "row", alignItems: "center", gap: 2, minHeight: 44, paddingHorizontal: 6 }}>
        <Icon name="ChevronLeft" size={18} color={c.foreground} /><Text style={[t.label, { fontWeight: "500" }]}>Back</Text>
      </Pressable>
      <Text numberOfLines={1} style={[t.meta, { flex: 1, textAlign: "center" }]}>{nav.where}</Text>
      <IconButton icon="ChevronUp" label="Previous" disabled={!nav.prev} onPress={() => nav.prev?.()} theme={theme} compact={compact} />
      <IconButton icon="ChevronDown" label="Next" disabled={!nav.next} onPress={() => nav.next?.()} theme={theme} compact={compact} />
    </View>}
    <ScrollView style={{ flex: 1 }} contentContainerStyle={{ paddingHorizontal: pad, paddingTop: compact ? 16 : 22, paddingBottom: 32 }}>
      {/* Cards read at full width; everything else keeps a readable measure. */}
      <View style={{ width: "100%", maxWidth: open.kind === "card" ? undefined : 760 }}>{body}</View>
    </ScrollView>
  </View>;
}

const statusWord = (s: string) => s === "waiting" ? "Waiting" : s === "pending" ? "Not started" : s === "working" ? "In progress" : s === "blocked" ? "Waiting on you" : s === "done" ? "Done" : s === "waived" ? "Waived" : s;
const repairing = (p: Pr) => !!p.snapshot && p.snapshot.state === "OPEN" && (p.snapshot.failedChecks.length > 0 || !!p.snapshot.otherFailedChecks?.length || !!p.snapshot.conflict || !!p.snapshot.threads.length);
const failingPrs = (w: Workspace) => w.prs.filter(p => p.snapshot?.state === "OPEN" && (p.snapshot.failedChecks.length > 0 || !!p.snapshot.otherFailedChecks?.length || p.snapshot.conflict));

/** A subagent's line: its state in words and how long ago it last moved. */
function nodeLine(n: AgentTreeNode, now: number): string {
  const when = n.lastActivityAt ? ago(n.lastActivityAt, now) : null;
  return n.status === "running" || n.status === "initializing" ? "working" : n.status === "error" ? "stopped with an error" : n.status === "closed" ? `closed${when ? ` · ${when}` : ""}` : `idle${when ? ` · ${when}` : ""}`;
}

function cardGlyph(card: ViewCard): string {
  const kinds = new Set<string>(card.blocks.map(b => b.type));
  return kinds.has("chart") ? "ChartColumn" : kinds.has("table") ? "Table" : kinds.has("list") ? "ListChecks" : kinds.has("media") ? "Image" : kinds.has("code") ? "Code" : kinds.has("files") ? "Files" : "LayoutList";
}

/** One stack's PRs, base to top, joined by the stack line: each PR's state in words, its checks and what's queued for its agent. */
function StackLadder({ w, prs, now, theme, compact, onPick }: { w: Workspace; prs: readonly Pr[]; now: number; theme: Theme; compact: boolean; onPick: (o: Open) => void }) {
  const c = theme.colors; const t = text(c, compact);
  const live = w.batches.filter(b => b.state === "pending" || b.state === "sending" || b.state === "sent" || b.state === "uncertain");
  return <View>
    {prs.map((p, i) => {
      const tone = prTone(p); const st = compactPrStatus(p); const s = p.snapshot;
      const queued = queuedWords(live.flatMap(b => b.tasks.filter(x => x.target === p.key).map(x => ({ kind: x.kind, sent: b.state === "sent" }))));
      const checks = s?.state === "OPEN" ? checksLine(p) : null;
      return <Pressable key={p.key} accessibilityRole="button" accessibilityLabel={`#${p.number} ${s?.title ?? ""}, ${st.label}`} onPress={() => onPick({ kind: "pr", key: p.key })}
        style={state => ({ ...focusRing((state as { focused?: boolean }).focused, c, true), flexDirection: "row", gap: 12, paddingRight: 8, borderRadius: 6, backgroundColor: (state as { hovered?: boolean }).hovered ? c.surface1 : "transparent" })}>
        {/* The stack line: a dot per PR on one rule, base at the top of the list. */}
        <View style={{ width: 16, alignItems: "center" }}>
          <View style={{ width: 2, height: 12, backgroundColor: i === 0 ? "transparent" : c.border }} />
          <View style={{ width: 10, height: 10, borderRadius: 5, borderWidth: 2, borderColor: toneColor(c, tone), backgroundColor: tone === "merged" ? toneColor(c, tone) : c.surface0 }} />
          <View style={{ width: 2, flex: 1, backgroundColor: i === prs.length - 1 ? "transparent" : c.border }} />
        </View>
        <View style={{ flex: 1, minWidth: 0, paddingVertical: 6, gap: 2 }}>
          <View style={{ flexDirection: "row", alignItems: "baseline", gap: 8 }}>
            <RichText plain numberOfLines={1} style={[t.label, { flex: 1, minWidth: 0 }]}>{s?.title ?? `#${p.number}`}</RichText>
            <Text style={[t.meta, { flexShrink: 0, color: tone === "danger" || tone === "warning" ? toneColor(c, tone) : c.foregroundMuted }]}>#{p.number} · {prWord(st.label)}</Text>
          </View>
          {!!checks && <Text numberOfLines={2} style={t.small}>{checks}</Text>}
          {!!queued && <Text numberOfLines={1} style={t.small}>{queued}</Text>}
        </View>
      </Pressable>;
    })}
  </View>;
}

/** One stack in All pull requests: its name and words over its ladder; a stack that merged whole is folded to one line. */
function AllStack({ w, stack, words, now, theme, compact, onPick }: { w: Workspace; stack: string; words: string; now: number; theme: Theme; compact: boolean; onPick: (o: Open) => void }) {
  const c = theme.colors; const t = text(c, compact);
  const prs = stackOrder(w.prs.filter(p => p.stack === stack));
  const settled = prs.filter(p => p.snapshot?.state === "MERGED" || p.snapshot?.state === "CLOSED");
  const [showMerged, setShowMerged] = useState(false);
  const shown = showMerged ? prs : prs.filter(p => !settled.includes(p));
  return <View style={{ gap: 4 }}>
    <Pressable accessibilityRole="button" onPress={() => onPick({ kind: "stack", stack })} style={{ flexDirection: "row", alignItems: "center", gap: 8, paddingVertical: 4 }}>
      <Icon name="Layers" size={14} color={c.foreground} /><Text style={[t.label, { flex: 1 }]}>{stack}</Text><Text style={t.meta}>{words}</Text>
    </Pressable>
    <StackLadder w={w} prs={shown} now={now} theme={theme} compact={compact} onPick={onPick} />
    {settled.length > 0 && <Pressable accessibilityRole="button" accessibilityState={{ expanded: showMerged }} onPress={() => setShowMerged(v => !v)} style={{ alignSelf: "flex-start", flexDirection: "row", alignItems: "center", gap: 4, paddingVertical: compact ? 10 : 4, paddingLeft: 28 }}>
      <Icon name={showMerged ? "ChevronDown" : "ChevronRight"} size={12} color={c.foregroundMuted} />
      <Text style={t.meta}>{showMerged ? "Hide merged" : `${settled.length} merged`}</Text>
    </Pressable>}
  </View>;
}

/** What a PR's checks are doing, in words: the failed ones by name, else running or passed. */
function checksLine(p: Pr): string | null {
  const s = p.snapshot; if (!s) return null;
  const failed = [...s.failedChecks, ...(s.otherFailedChecks ?? [])];
  if (failed.length) return `Failed: ${failed.join(", ")}`;
  const state = checksState(s);
  return state === "running" ? "Checks running" : state === "not-started" ? "Checks haven't started" : "Checks passed";
}

/** Above a card opened from a question's link: the way back to that question. */
function BackTo({ label, theme, compact, onPress }: { label: string; theme: Theme; compact: boolean; onPress: () => void }) {
  const c = theme.colors; const t = text(c, compact);
  return <Pressable accessibilityRole="button" accessibilityLabel={label} onPress={onPress}
    style={s => ({ alignSelf: "flex-start", flexDirection: "row", alignItems: "center", gap: 4, marginBottom: 12, marginLeft: -6, paddingVertical: compact ? 10 : 4, paddingHorizontal: 6, borderRadius: 6, backgroundColor: s.pressed ? c.surface2 : (s as { hovered?: boolean }).hovered ? c.surface1 : "transparent" })}>
    <Icon name="ChevronLeft" size={14} color={c.foregroundMuted} /><Text style={[t.meta, { color: c.foreground }]}>{label}</Text>
  </Pressable>;
}

function LinkLine({ theme, compact, icon, glyph, title, url, onPress }: { theme: Theme; compact: boolean; icon?: string; glyph?: string; title: string; url: string; onPress: () => void }) {
  const c = theme.colors; const t = text(c, compact);
  return <Pressable accessibilityRole="link" accessibilityLabel={`${title}, opens ${url}`} onPress={onPress}
    style={s => ({ flexDirection: "row", alignItems: "center", gap: 10, paddingVertical: compact ? 12 : 8, paddingHorizontal: 8, marginHorizontal: -8, borderRadius: 6, backgroundColor: (s as { hovered?: boolean }).hovered ? c.surface1 : "transparent" })}>
    <RowGlyph icon={glyph ?? icon ?? "Link"} color={c.foregroundMuted} size={14} theme={theme} />
    <View style={{ flex: 1, minWidth: 0 }}><RichText plain numberOfLines={1} style={t.label}>{title}</RichText><Text numberOfLines={1} style={t.small}>{url}</Text></View>
    <Icon name="ExternalLink" size={13} color={c.foregroundMuted} />
  </Pressable>;
}

/** All pull requests' subtitle: "7 PRs in 2 stacks and 1 lone PR", each kind named only when there is one. */
function allWords(prs: number, groups: readonly { kind: "stack" | "lone" }[]): string {
  const stacks = groups.filter(g => g.kind === "stack").length; const lone = groups.length - stacks;
  const parts = [stacks ? `${stacks} ${stacks === 1 ? "stack" : "stacks"}` : null, lone ? `${lone} lone ${lone === 1 ? "PR" : "PRs"}` : null].filter(Boolean);
  return `${prs} ${prs === 1 ? "PR" : "PRs"}${parts.length ? ` in ${parts.join(" and ")}` : ""}`;
}

/** A PR's state as the index's right slot says it: the PR rows' own words, short and lower case. */
export function prWord(label: string): string {
  const words: Record<string, string> = { Conflicts: "conflict", "Checks failed": "check failed", "Optional check failed": "optional check failed", "Optional checks failed": "optional checks failed", "Changes requested": "changes requested" };
  return words[label] ?? label.toLowerCase();
}

/** The repairs queued or sent for one PR, then "N more queued" for the rest of that message (it opens the Send ask). */
function PrRepairs({ w, prKey, now, theme, compact, onPick }: { w: Workspace; prKey: string; now: number; theme: Theme; compact: boolean; onPick: (o: Open) => void }) {
  const c = theme.colors; const t = text(c, compact);
  const live = w.batches.filter(b => b.state === "pending" || b.state === "sending" || b.state === "sent" || b.state === "uncertain");
  const mine = live.flatMap(b => b.tasks.filter(x => x.target === prKey).map(x => ({ task: x, sent: b.state === "sent" })));
  const others = live.reduce((n, b) => n + b.tasks.filter(x => x.target !== prKey).length, 0);
  const send = needsYou(w, now).find(n => n.kind === "send");
  return <View style={{ marginTop: 18, paddingTop: 14, gap: 8, borderTopWidth: 1, borderTopColor: c.border }}>
    <Text accessibilityRole="header" style={t.section}>Messages to the agent</Text>
    {mine.length ? mine.map(({ task, sent }) => <View key={task.key} style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
      <Icon name={sent ? "CircleCheck" : "CircleDashed"} size={13} color={c.foregroundMuted} />
      <RichText plain style={[t.body, { flex: 1, minWidth: 0 }]}>{task.title}</RichText>
      <Text style={t.meta}>{sent ? "Sent" : "Queued"}</Text>
    </View>) : <Text style={t.meta}>Nothing for this PR is in the next message.</Text>}
    {others > 0 && <Pressable accessibilityRole="button" accessibilityLabel={`${others} more queued for other PRs${send ? ", open the Send" : ""}`} disabled={!send} onPress={() => send && onPick({ kind: "need", item: send })}
      style={{ alignSelf: "flex-start", flexDirection: "row", alignItems: "center", gap: 4, paddingVertical: compact ? 10 : 2 }}>
      <Text style={[t.meta, send ? { color: c.foreground } : null]}>{others} more queued</Text>
      {send && <Icon name="ChevronRight" size={13} color={c.foregroundMuted} />}
    </Pressable>}
  </View>;
}

export type { Row as ViewRRow };
