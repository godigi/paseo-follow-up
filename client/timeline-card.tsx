import type { ReactNode } from "react";
import { View } from "react-native";
import type { PluginTimelineItemProps } from "@getpaseo/plugin/client";
import { Icon } from "@getpaseo/plugin/client/ui";
import { Pressable, Text } from "./text";
import { RichText } from "./rich-text";

/**
 * The one frame for Follow-up's chat cards (the created card, client/created.tsx; the moment cards, client/moments.tsx):
 * a 28 px tile, the title with its status word and a chevron when it opens, one muted meta line, then anything else.
 * A card that opens is a link with a hover fill; one that doesn't is plain words with the same label.
 */
export function TimelineCard({ theme, compact, glyph, dot = null, title, titleRich = false, strong, word = "", wordColor, link = null, meta = "", metaLines = 1, onPress, label, hint, edge = null, children }: {
  theme: PluginTimelineItemProps["theme"]; compact: boolean; glyph: ReactNode;
  /** The tile's corner dot: a colour (filled) or "closed" (hollow); null draws none. */
  dot?: string | "closed" | null;
  title: string;
  /** The title is agent-written text: Markdown marks read as marks (invariant 187). */
  titleRich?: boolean;
  strong: boolean; word?: string; wordColor?: string; link?: string | null; meta?: string; metaLines?: number;
  /** Null: words only, no chevron. */
  onPress: (() => void) | null; label: string; hint?: string;
  /** The border's colour when the card needs the developer (amber, as the Needs you card); null: the hairline. */
  edge?: string | null;
  children?: ReactNode;
}) {
  const c = theme.colors;
  const tile = compact ? 32 : 28;
  const titleStyle = { flex: 1, minWidth: 0, color: c.foreground, fontSize: compact ? 14 : 13, lineHeight: compact ? 20 : 18, fontWeight: strong ? "600" as const : "500" as const };
  const body = <>
    <View style={{ width: tile, height: tile, borderRadius: 7, backgroundColor: c.surface2, alignItems: "center", justifyContent: "center", marginTop: 1 }}>
      {glyph}
      {dot && <View style={{ position: "absolute", right: -3, bottom: -3, width: 10, height: 10, borderRadius: 5, borderWidth: 2, borderColor: c.surface1,
        backgroundColor: dot === "closed" ? c.surface1 : dot }}>{dot === "closed" && <View style={{ flex: 1, borderRadius: 3, borderWidth: 1.5, borderColor: c.foregroundMuted }} />}</View>}
    </View>
    <View style={{ flex: 1, minWidth: 0 }}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
        {titleRich ? <RichText plain numberOfLines={1} style={titleStyle}>{title}</RichText> : <Text numberOfLines={1} style={titleStyle}>{title}</Text>}
        {!!word && <Text style={{ color: wordColor ?? c.foregroundMuted, fontSize: 12, lineHeight: 17 }}>{word}{link ? <Text style={{ color: c.foregroundMuted }}> · </Text> : null}{link ? <Text style={{ color: c.foreground, fontWeight: "500" }}>{link}</Text> : null}</Text>}
        {/* No chevron: its width stays, so status words line up down the chat. */}
        {onPress ? <Icon name="ChevronRight" size={14} color={c.foregroundMuted} /> : !!word && <View style={{ width: 14 }} />}
      </View>
      {!!meta && <Text numberOfLines={metaLines} style={{ color: c.foregroundMuted, fontSize: 12, lineHeight: 17, marginTop: 1 }}>{meta}</Text>}
      {children}
    </View>
  </>;
  const frame = { flexDirection: "row" as const, gap: 10, alignItems: "flex-start" as const, borderRadius: 10, borderWidth: 1, borderColor: edge ?? c.border, paddingHorizontal: compact ? 14 : 12, paddingVertical: compact ? 12 : 10, minHeight: compact ? 56 : undefined };
  return <View style={{ width: "100%", maxWidth: compact ? undefined : 560 }}>
    {onPress
      ? <Pressable accessibilityRole="link" accessibilityLabel={label} accessibilityHint={hint} onPress={onPress}
          style={state => ({ ...frame, backgroundColor: state.pressed || (state as { hovered?: boolean }).hovered ? c.surface2 : c.surface1 })}>{body}</Pressable>
      : <View accessible accessibilityLabel={label} style={{ ...frame, backgroundColor: c.surface1 }}>{body}</View>}
  </View>;
}
