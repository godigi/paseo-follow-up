import { View } from "react-native";
import { Icon } from "@getpaseo/plugin/client/ui";
import { Pressable, Text } from "./text";
import { useOpenLink } from "./open-link";
import { SpecCardChip } from "./shown-cards";
import { useCardsOn } from "./display";
import { IconButton, text, type Theme } from "./kit";
import { raised } from "./theme";
import { LinkedGlyph, useLinked, useLinkedSheets } from "./linked";
import { specSource } from "./spec";
import { specLabel } from "../shared/spec";
import { DIRECT_MAX, directLinks, linkedRow, type RowGlyph } from "../shared/linked-display";
import type { LinkedViewItem } from "../shared/linked";
import type { ListWorkspace as Workspace } from "../shared/list";

/** `short`: the chip's label, the item's key ("ACME-431") when it has one, else its title. */
type Direct = { key: string; title: string; short: string; meta: string; url: string; glyph: RowGlyph; spec: boolean };

/** The spec (from the workspace record, so it draws before the linked read lands) and the open linked items. */
function useDirect(w: Workspace, max: number): { rows: Direct[]; more: number; specCard: boolean } {
  const query = useLinked(w.id);
  const items = (query.data?.items ?? []) as LinkedViewItem[];
  const { shown, more } = directLinks(items, max);
  const rows: Direct[] = [];
  if (w.spec?.url) rows.push({ key: "spec", title: specLabel(w.spec), meta: `Spec · ${specSource(w)}`, url: w.spec.url, glyph: { type: "lucide", name: "FileText" }, spec: true, short: "Spec" });
  for (const i of shown) { const r = linkedRow(i, w.mainAgentId); rows.push({ key: i.key, title: r.lead && r.lead !== r.title ? `${r.lead} · ${r.title}` : r.title, short: r.lead || r.title, meta: r.meta, url: i.url!, glyph: r.glyph, spec: false }); }
  const specCard = useCardsOn() && !!w.shownCards?.some(s => s.id === "spec") && !w.spec?.url;
  return { rows, more, specCard };
}

/**
 * "Spec and linked" in the wide view's work column (invariant 196): the spec first, then each open linked item, every
 * row opening its page in one click; past `DIRECT_MAX.rows`, "Show N more" opens the Linked sheet, and the pencil
 * adds, removes or edits the spec link there. Its place is fixed: with nothing linked it says so in one line.
 */
export function LinksBlock({ workspace: w, theme, compact }: { workspace: Workspace; theme: Theme; compact: boolean }) {
  const c = theme.colors; const t = text(c, compact);
  const openUrl = useOpenLink();
  const { rows, more, specCard } = useDirect(w, DIRECT_MAX.rows);
  const sheets = useLinkedSheets(w, theme, compact);
  return <View testID="follow-up-links" accessibilityLabel="Spec and linked" style={[{ marginHorizontal: compact ? 16 : 12, marginTop: 12, borderRadius: 8, overflow: "hidden", backgroundColor: c.surface0 }, raised(c)]}>
    <View style={{ flexDirection: "row", alignItems: "center", gap: 6, paddingLeft: 12, paddingRight: 4, minHeight: 36 }}>
      <Text accessibilityRole="header" style={[t.label, { flex: 1, fontSize: 13 }]}>Spec and linked</Text>
      <IconButton icon="Pencil" label="Edit the spec link and linked items" onPress={sheets.open} theme={theme} compact={compact} />
    </View>
    {specCard && <View style={{ paddingHorizontal: 12, paddingBottom: 8 }}><SpecCardChip workspace={w} theme={theme} compact={compact} /></View>}
    {rows.map(r => <Pressable key={r.key} accessibilityRole="link" accessibilityLabel={`Open ${r.spec ? "the spec: " : ""}${r.title}`} onPress={() => openUrl(r.url)}
      style={state => ({ flexDirection: "row", alignItems: "center", gap: 10, paddingHorizontal: 12, paddingVertical: 7, borderTopWidth: 1, borderTopColor: c.border,
        backgroundColor: state.pressed ? c.surface2 : (state as { hovered?: boolean }).hovered ? c.surface1 : "transparent" })}>
      <View style={{ width: 16, alignItems: "center" }}><LinkedGlyph glyph={r.glyph} colors={c} size={14} /></View>
      <View style={{ flex: 1, minWidth: 0 }}>
        <Text numberOfLines={1} style={[t.label, { fontSize: 13, fontWeight: r.spec ? "600" : "500" }]}>{r.title}</Text>
        {!!r.meta && <Text numberOfLines={1} style={t.small}>{r.meta}</Text>}
      </View>
      <Icon name="ArrowUpRight" size={13} color={c.foregroundMuted} />
    </Pressable>)}
    {!rows.length && !specCard && <Text style={[t.small, { paddingHorizontal: 12, paddingBottom: 10 }]}>No spec or linked items yet. Agents link the issues and threads they start from.</Text>}
    {more > 0 && <Pressable accessibilityRole="button" accessibilityLabel={`Show ${more} more linked items`} onPress={sheets.open}
      style={state => ({ paddingHorizontal: 12, paddingVertical: 8, borderTopWidth: 1, borderTopColor: c.border, backgroundColor: (state as { hovered?: boolean }).hovered ? c.surface1 : "transparent" })}>
      <Text style={[t.small, { color: c.foreground }]}>Show {more} more</Text>
    </Pressable>}
    {sheets.element}
  </View>;
}

/**
 * The same links as one wrapping line of chips (the side panel and phones, under the header): the spec, then each open
 * linked item, each opening its page in one click; "+N" opens the Linked sheet. Nothing when there is nothing.
 */
export function LinksStrip({ workspace: w, theme, compact }: { workspace: Workspace; theme: Theme; compact: boolean }) {
  const c = theme.colors;
  const openUrl = useOpenLink();
  const { rows, more, specCard } = useDirect(w, compact ? DIRECT_MAX.chips - 1 : DIRECT_MAX.chips);
  const sheets = useLinkedSheets(w, theme, compact);
  if (!rows.length && !specCard && more <= 0) return sheets.element;
  const chip = (key: string, label: string, a11y: string, onPress: () => void, glyph: RowGlyph | null, strong = false) => <Pressable key={key} accessibilityRole={glyph ? "link" : "button"} accessibilityLabel={a11y} onPress={onPress} hitSlop={compact ? 0 : 4}
    style={state => ({ flexDirection: "row", alignItems: "center", gap: 5, maxWidth: compact ? 170 : 180, minHeight: compact ? 36 : 24, paddingHorizontal: compact ? 10 : 8, borderRadius: 999, borderWidth: 1, borderColor: c.border,
      backgroundColor: state.pressed ? c.surface2 : (state as { hovered?: boolean }).hovered ? c.surface1 : "transparent" })}>
    {glyph && <LinkedGlyph glyph={glyph} colors={c} size={compact ? 13 : 12} />}
    <Text numberOfLines={1} style={{ flexShrink: 1, color: c.foreground, fontSize: 12, lineHeight: 16, fontWeight: strong ? "600" : "500" }}>{label}</Text>
  </Pressable>;
  return <>
    <View testID="follow-up-links-strip" style={{ flexDirection: "row", alignItems: "center", gap: compact ? 6 : 6, flexWrap: "wrap", marginTop: 2 }}>
      {specCard && <SpecCardChip workspace={w} theme={theme} compact={compact} />}
      {rows.map(r => chip(r.key, r.short, `Open ${r.spec ? "the spec: " : ""}${r.title}`, () => openUrl(r.url), r.glyph, r.spec))}
      {more > 0 ? chip("more", `+${more}`, `Show ${more} more linked items`, sheets.open, null) : <IconButton key="edit" icon="Pencil" label="Edit the spec link and linked items" onPress={sheets.open} theme={theme} compact={compact} />}
    </View>
    {sheets.element}
  </>;
}
