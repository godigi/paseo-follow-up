import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import { useOpenLink } from "./open-link";
import { Platform, View, type StyleProp, type ViewStyle } from "react-native";
import { Pressable, Text } from "./text";
import { Icon } from "@getpaseo/plugin/client/ui";
import { type PluginSvgIcon } from "@getpaseo/plugin/client";
import { PressScale, Spinner } from "./motion";
import { disabledPrimary, raised, tint, withAlpha, type Colors, type Theme } from "./theme";
import { FoldButton, PANEL_FOLDS, useFold, type PanelFold } from "./fold";
import { HintBubble, HintIcon, useHint } from "./hint";
import { messageEnter, readSendShortcut } from "../shared/send-shortcut";

export type { Theme } from "./theme";

/** Re-render on an interval so "3m ago" keeps counting between polls. */
export function useNow(intervalMs = 30_000): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => { const id = setInterval(() => setNow(Date.now()), intervalMs); return () => clearInterval(id); }, [intervalMs]);
  return now;
}

export { errorText } from "../shared/errors";

/**
 * The type scale. Desktop values are the long-standing ones; `compact` (phones) steps body and titles up for reading at
 * arm's length and keeps hierarchy in weight and colour: one 600 line per block, supporting text muted. `ask` is the one
 * line per pane you act on; `section` heads groups (sentence case on phones, small caps on desktop).
 */
export const text = (colors: Colors, compact = false) => {
  const cap = (n: number) => Platform.OS === "web" ? {} : { maxFontSizeMultiplier: n };
  return {
    headline: { color: colors.foreground, fontSize: compact ? 20 : 21, lineHeight: compact ? 26 : 29, fontWeight: "600" as const, letterSpacing: -0.2, ...cap(1.4) },
    title: { color: colors.foreground, fontSize: compact ? 17 : 15, lineHeight: compact ? 23 : 21, fontWeight: "600" as const, ...cap(1.4) },
    ask: { color: colors.foreground, fontSize: compact ? 16 : 15, lineHeight: compact ? 22 : 21, fontWeight: "600" as const, ...cap(1.4) },
    body: { color: colors.foreground, fontSize: compact ? 14 : 13, lineHeight: compact ? 20 : 18, ...cap(1.4) },
    meta: { color: colors.foregroundMuted, fontSize: 12, lineHeight: 17, fontVariant: ["tabular-nums" as const], ...cap(1.25) },
    small: { color: colors.foregroundMuted, fontSize: 11, lineHeight: 15, fontVariant: ["tabular-nums" as const], ...cap(1.25) },
    label: { color: colors.foreground, fontSize: compact ? 14 : 13, lineHeight: compact ? 20 : 18, fontWeight: "600" as const, ...cap(1.4) },
    section: compact
      ? { color: colors.foregroundMuted, fontSize: 13, lineHeight: 18, fontWeight: "600" as const, ...cap(1.25) }
      : { color: colors.foregroundMuted, fontSize: 11, lineHeight: 15, fontWeight: "600" as const, letterSpacing: 0.5, textTransform: "uppercase" as const },
  };
};

/** Spacing tokens. Phones get a 16 gutter, roomier rows and 44px controls; desktop keeps today's density. */
export const space = (compact = false) => compact
  ? { gutter: 16, section: 16, stack: 6, rowV: 12, rowH: 16, card: 14, control: 44, row: 48 }
  : { gutter: 12, section: 12, stack: 4, rowV: 9, rowH: 12, card: 12, control: 32, row: 32 };

/**
 * Bottom clearance for anything that touches the screen's bottom edge on a phone (the composer dock, the undo bar,
 * sheet footers). The plugin has no safe-area provider: web uses env() (0 unless the host sets viewport-fit=cover, so
 * the max() still leaves 12), native uses the gesture-bar / home-indicator heights. Desktop gets nothing.
 */
export function bottomInset(compact: boolean, extra = 0): ViewStyle {
  if (!compact) return {};
  if (Platform.OS === "web") return { paddingBottom: `max(${12 + extra}px, calc(env(safe-area-inset-bottom) + ${extra}px))` as unknown as number };
  return { paddingBottom: (Platform.OS === "ios" ? 34 : 24) + extra };
}
/** The same clearance as a number, for absolutely positioned bars (web can't do env() in `bottom`, so it uses 12). */
export const bottomGap = (compact: boolean) => !compact || Platform.OS === "web" ? 12 : Platform.OS === "ios" ? 34 : 24;

// ---------- keyboard send ----------
//
// Root cause of "I can't press command+enter to send (or enter)": no card or sheet had a key handler at all, and the
// answer field is multiline, so Enter only added a newline. Every dialog or card with a primary action wraps its body in
// SubmitScope and marks that Button with `shortcut` (tests/keyboard-send.test.ts fails otherwise).

type DomKey = { key: string; metaKey: boolean; ctrlKey: boolean; altKey: boolean; shiftKey: boolean; repeat: boolean; isComposing?: boolean; keyCode?: number; defaultPrevented?: boolean; target: unknown; preventDefault(): void; stopPropagation(): void };
type DomNode = { addEventListener(t: "keydown", f: (e: DomKey) => void): void; removeEventListener(t: "keydown", f: (e: DomKey) => void): void };
const isMac = () => typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test((navigator as { platform?: string }).platform ?? navigator.userAgent ?? "");
/** The page's localStorage, or null where there is none or it throws (a sandboxed frame). */
const webStorage = () => { try { return (globalThis as { localStorage?: { getItem(k: string): string | null } }).localStorage ?? null; } catch { return null; } };
/** "⌘↵" on a Mac, "Ctrl ↵" elsewhere: the hint a primary Button shows on desktop web. */
export const submitHint = () => isMac() ? "⌘↵" : "Ctrl ↵";

/**
 * What a keydown inside a SubmitScope does. Cmd+Enter (Ctrl+Enter off a Mac) submits from anywhere, including the
 * note field. Plain Enter submits only when focus is on nothing that uses Enter itself: not a button, a link, a radio
 * or a switch, and not a multiline field unless that field is a message box whose Enter sends (`send` "enter": Paseo's
 * composer rule, shared/send-shortcut.ts). Repeats, IME composition (keyCode 229 too) and Shift/Alt never submit.
 */
export function submitKey(e: Pick<DomKey, "key" | "metaKey" | "ctrlKey" | "altKey" | "shiftKey" | "repeat" | "isComposing" | "keyCode">, target: { tag?: string; role?: string | null; multiline?: boolean; send?: "enter" | "mod-enter" }, mac: boolean): boolean {
  if (e.key !== "Enter" || e.repeat || e.isComposing || e.keyCode === 229 || e.altKey || e.shiftKey) return false;
  if (mac ? e.metaKey : e.ctrlKey) return true;
  if (e.metaKey || e.ctrlKey) return false;
  const tag = (target.tag ?? "").toUpperCase();
  if (tag === "TEXTAREA" || target.multiline) return target.send === "enter";
  if (tag === "BUTTON" || tag === "A" || tag === "SELECT") return false;
  return !["button", "link", "radio", "checkbox", "switch", "tab", "menuitem", "option"].includes(target.role ?? "");
}

/**
 * Wraps a card or sheet whose primary action the keyboard can trigger. Fires `onSubmit` once per press and never while
 * `enabled` is false (Send disabled, e.g. Something else with no words), and stops the key so the host's own
 * Cmd+Enter (the composer) doesn't also act on it. Web only; native keyboards submit through the button.
 */
export function SubmitScope({ enabled, onSubmit, children, style, accessibilityRole, accessibilityLabel, message = false, compact = false }: { enabled: boolean; onSubmit: () => void; children: ReactNode; style?: StyleProp<ViewStyle>; accessibilityRole?: "summary"; accessibilityLabel?: string;
  /** A box that sends a message to an agent: Enter in its field behaves like Paseo's composer (`messageEnter`). */ message?: boolean;
  /** The host's compact layout (phones, narrow windows), where Enter in a message box stays a new line. */ compact?: boolean }) {
  const ref = useRef<View>(null);
  const latest = useRef({ enabled, onSubmit, message, compact }); latest.current = { enabled, onSubmit, message, compact };
  const busy = useRef(false);
  useEffect(() => {
    const node = ref.current as unknown as DomNode | null;
    if (Platform.OS !== "web" || !node?.addEventListener) return;
    const onKey = (e: DomKey) => {
      // A control inside that already took the key (a suggestion list's Enter) keeps it.
      if (e.defaultPrevented) return;
      const t = e.target as { tagName?: string; getAttribute?: (n: string) => string | null } | null;
      // Paseo's "Send with" setting is read on each press, so a change there applies at once, with no reload.
      const send = latest.current.message ? messageEnter(true, latest.current.compact, readSendShortcut(webStorage())) : undefined;
      const target = { tag: t?.tagName, role: t?.getAttribute?.("role") ?? null, send };
      if (!submitKey(e, target, isMac())) return;
      // Plain Enter in a message field with nothing to send stays the field's own (a new line), as in Paseo's composer.
      if (send === "enter" && !e.metaKey && !e.ctrlKey && !latest.current.enabled && (target.tag ?? "").toUpperCase() === "TEXTAREA") return;
      e.preventDefault(); e.stopPropagation();
      if (!latest.current.enabled || busy.current) return;
      busy.current = true; setTimeout(() => { busy.current = false; }, 600);
      latest.current.onSubmit();
    };
    node.addEventListener("keydown", onKey);
    return () => node.removeEventListener("keydown", onKey);
  }, []);
  return <View ref={ref} style={style} accessibilityRole={accessibilityRole} accessibilityLabel={accessibilityLabel}>{children}</View>;
}

export type ButtonKind = "primary" | "secondary" | "ghost" | "danger";
/** One button vocabulary for the whole plugin: 32px on desktop with a hit slop, 44px on touch layouts. */
export function Button({ title, onPress, theme, kind = "secondary", disabled = false, loading = false, icon, compact = false, accessibilityLabel, accessibilityHint, grow = false, shortcut = false, keyHint, nativeID, onInteract }: {
  /** Focus and hover, for a surface that pauses while the button is in use (the Undo bar). */ onInteract?: (event: "focus" | "blur" | "hoverIn" | "hoverOut") => void;
  /** A DOM id on web, so focusSoon can move focus here after the control that had it goes away. */ nativeID?: string;
  title: string; onPress: () => void; theme: Theme; kind?: ButtonKind; disabled?: boolean; loading?: boolean; icon?: string; compact?: boolean; accessibilityLabel?: string; accessibilityHint?: string; grow?: boolean;
  /** The SubmitScope's action: shows a quiet ⌘↵ on desktop web. */ shortcut?: boolean;
  /** A key that does what this button does from elsewhere on the screen (Home's ↵ for Open full): the same quiet hint. */ keyHint?: string;
}) {
  const c = theme.colors;
  // A disabled primary is neutral (disabledPrimary), not a faded accent; other kinds fade.
  const off = kind === "primary" && disabled && !loading ? disabledPrimary(c) : null;
  const fg = off ? off.text : kind === "primary" ? c.accentForeground : kind === "danger" ? c.statusDanger : c.foreground;
  const inactive = disabled || loading;
  return <PressScale nativeID={nativeID} onFocus={() => onInteract?.("focus")} onBlur={() => onInteract?.("blur")} onHoverIn={() => onInteract?.("hoverIn")} onHoverOut={() => onInteract?.("hoverOut")} accessibilityRole="button" accessibilityLabel={accessibilityLabel ?? title} accessibilityHint={accessibilityHint} accessibilityState={{ disabled: inactive, busy: loading }}
    disabled={inactive} onPress={onPress} hitSlop={compact ? 0 : 4} outerStyle={grow ? { flexGrow: 1 } : { alignSelf: "flex-start" }}
    style={({ pressed, hovered }) => ({
      minHeight: compact ? 44 : 32, paddingHorizontal: compact ? 14 : 11, borderRadius: compact ? 8 : 6, flexDirection: "row", alignItems: "center", justifyContent: "center", gap: 6,
      opacity: disabled && !off ? 0.45 : 1,
      ...(off ? { backgroundColor: off.fill } : kind === "primary" ? { backgroundColor: pressed ? withAlpha(c.accent, 0.85) : hovered ? withAlpha(c.accent, 0.92) : c.accent }
        : kind === "ghost" ? { backgroundColor: pressed ? c.surface2 : hovered ? c.surface1 : "transparent" }
        : { ...raised(c), backgroundColor: pressed ? c.surface2 : hovered ? c.surface2 : c.surface1 }),
    })}>
    {loading ? <Spinner color={fg} size={12} /> : icon ? <Icon name={icon} size={compact ? 16 : 14} color={fg} /> : null}
    <Text numberOfLines={1} style={{ color: fg, fontSize: compact ? 14 : 12, lineHeight: compact ? 19 : 16, fontWeight: "600" }}>{title}</Text>
    {(shortcut || keyHint) && !inactive && !compact && Platform.OS === "web" && <Text accessibilityElementsHidden importantForAccessibility="no" style={{ color: fg, opacity: 0.6, fontSize: 11, lineHeight: 16, fontWeight: "500", marginLeft: 2 }}>{shortcut ? submitHint() : keyHint}</Text>}
  </PressScale>;
}

/** A square icon-only control with an accessible name, for settings and refresh. */
/**
 * One click opens a PR in the browser (a-row-that-names-a-pr-opens-it-in-one-click): an icon link beside a row's
 * action. It is navigation, not a decision, so it never counts as the row's one action and never takes the primary.
 * Web: an anchor, so Tab reaches it, Enter opens it and the hover title reads "Open #1630".
 */
export function PrLinkButton({ link, theme, compact = false }: { link: { url: string; number: number; label: string }; theme: Theme; compact?: boolean }) {
  const c = theme.colors;
  const size = compact ? 44 : 28;
  const tip = useRef<View | null>(null);
  const open = useOpenLink();
  useEffect(() => { if (Platform.OS === "web") (tip.current as unknown as { setAttribute?: (k: string, v: string) => void } | null)?.setAttribute?.("title", `Open #${link.number}`); }, [link.number]);
  return <View ref={tip}><PressScale accessibilityRole="link" accessibilityLabel={link.label} accessibilityHint="Opens in your browser" hitSlop={compact ? 0 : 6}
    {...(Platform.OS === "web" ? { href: link.url, hrefAttrs: { target: "_blank", rel: "noopener noreferrer" } } as object : {})}
    onPress={(e: { preventDefault?: () => void }) => { e?.preventDefault?.(); open(link.url); }}
    style={({ pressed, hovered }) => ({ width: size, height: size, borderRadius: 6, alignItems: "center", justifyContent: "center", backgroundColor: pressed ? c.surface2 : hovered ? c.surface1 : "transparent" })}>
    <Icon name="ExternalLink" size={compact ? 18 : 15} color={c.foregroundMuted} />
  </PressScale></View>;
}

export function IconButton({ icon, label, onPress, theme, compact = false, disabled = false, spinning = false, color, tooltip = false, nativeID }: { icon: string; label: string; onPress: () => void; theme: Theme; compact?: boolean; disabled?: boolean; spinning?: boolean; color?: string; tooltip?: boolean; nativeID?: string }) {
  const c = theme.colors;
  const size = compact ? 44 : 28;
  // tooltip: the label as the desktop hover title. React Native Web drops `title` on a Pressable, so it goes on a
  // wrapper's DOM node (the client/linked.tsx pattern).
  const tip = useRef<View | null>(null);
  useEffect(() => { if (tooltip && Platform.OS === "web") (tip.current as unknown as { setAttribute?: (k: string, v: string) => void } | null)?.setAttribute?.("title", label); }, [tooltip, label]);
  const button = <PressScale nativeID={nativeID} accessibilityRole="button" accessibilityLabel={label} disabled={disabled} onPress={onPress} hitSlop={compact ? 0 : 6}
    style={({ pressed, hovered }) => ({ width: size, height: size, borderRadius: 6, alignItems: "center", justifyContent: "center", backgroundColor: pressed ? c.surface2 : hovered ? c.surface1 : "transparent", opacity: disabled && !spinning ? 0.45 : 1 })}>
    {spinning ? <Spinner color={color ?? c.foregroundMuted} size={14} label={label} /> : <Icon name={icon} size={compact ? 18 : 15} color={color ?? c.foregroundMuted} />}
  </PressScale>;
  return tooltip ? <View ref={tip}>{button}</View> : button;
}

export type CardTone = "plain" | "attention" | "success";
/**
 * A raised container with an icon title. Attention cards trade the ring for a warning border. `search`: the section
 * is being searched (client/section-search.tsx), and its field takes the title's place in the header.
 * `fold`: a section of the workspace panel (invariant 132, panel-sections-fold). The title, count and chevron are one
 * button (client/fold.tsx), remembered per device per section; folded, the body unmounts and the header keeps the
 * count and `summary`. Controls in `right` (search, tabs) sit outside the button and show only while open.
 */
/** True inside a work tab (client/work-tabs.tsx): a Card draws its body and its own controls, never its title or fold. */
/** Inside a work tab (client/work-tabs.tsx): `"bar"` when the card's own controls (one icon) sit in the tab bar's free end. */
export const CardInTab = createContext<boolean | "bar">(false);

export function Card({ theme, icon, title, tone = "plain", count, right, children, compact = false, style, search, fold, hint }: {
  theme: Theme; icon: string | PluginSvgIcon; title: string; tone?: CardTone; count?: string | number; right?: ReactNode; children: ReactNode; compact?: boolean; style?: StyleProp<ViewStyle>; search?: ReactNode;
  /** The section's help text, behind a ? after the title (client/hint.tsx); never in the body. */
  hint?: string;
  fold?: { id: PanelFold; defaultOpen?: boolean; /** Shown while folded. */ summary?: ReactNode; /** Shown while open (the tasks' line). */ openSummary?: ReactNode; /** What a screen reader hears after the title; else the count. */ label?: string };
}) {
  const c = theme.colors;
  const tabbed = useContext(CardInTab);
  const state = useFold(fold && !tabbed ? PANEL_FOLDS[fold.id] : null, fold?.defaultOpen ?? true);
  const open = !!tabbed || !fold || state.open;
  const [hintOpen, setHintOpen] = useState(false);
  const help = useHint(setHintOpen);
  const accent = tone === "attention" ? c.statusWarning : tone === "success" ? c.statusSuccess : null;
  const pad = { paddingHorizontal: compact ? 14 : 12, paddingTop: 10, paddingBottom: open ? 8 : 10, minHeight: compact ? 44 : undefined } as const;
  const row = { flexDirection: "row", alignItems: "center", gap: compact ? 8 : 7 } as const;
  // The icon never shrinks: a header whose title, tabs and search run wider than the card (Activity on a narrow
  // panel) squeezed it to a sliver, a stray mark before the title.
  const glyph = <View style={{ flexShrink: 0 }}>{typeof icon === "string" ? <Icon name={icon} size={compact ? 16 : 14} color={accent ?? c.foregroundMuted} /> : <Icon icon={icon} size={compact ? 16 : 14} color={accent ?? c.foregroundMuted} />}</View>;
  const titled = <>
    <Text accessibilityRole={fold ? undefined : "header"} numberOfLines={1} style={{ flexShrink: 0, color: accent ?? c.foreground, fontSize: compact ? 14 : 13, lineHeight: compact ? 20 : 18, fontWeight: "600" }}>{title}</Text>
    {!!hint && <HintIcon hint={help} text={hint} theme={theme} compact={compact} />}
    {count !== undefined && count !== "" && <Chip theme={theme} color={accent ?? c.foregroundMuted} label={String(count)} />}
  </>;
  const summary = fold ? (open ? fold.openSummary : fold.summary) : null;
  const summaryNode = summary == null || summary === "" ? null : typeof summary === "string"
    ? <Text numberOfLines={1} style={{ flexShrink: 1, color: c.foregroundMuted, fontSize: 12, lineHeight: 17, fontVariant: ["tabular-nums"] }}>{summary}</Text> : summary;
  let head: ReactNode;
  if (search) head = <View style={[row, pad]}>{glyph}{search}</View>;
  else if (!fold) head = <View style={[row, pad]}>{glyph}{titled}<View style={{ flex: 1 }} />{right}</View>;
  else {
    const spoken = fold.label ?? (count !== undefined && count !== "" ? String(count) : "");
    const button = <FoldButton open={open} onToggle={state.toggle} label={spoken ? `${title}, ${spoken}` : title} theme={theme} chevron="end"
      style={(hovered, pressed) => [row, pad, { flex: 1, minWidth: 0, backgroundColor: pressed ? c.surface2 : hovered ? c.surface1 : "transparent" }]}>
      {glyph}{titled}
      {/* With no summary the spacer takes no gap of its own, so a header with controls (Activity's tabs) keeps room. */}
      <View style={{ flex: 1, minWidth: 0, flexDirection: "row", justifyContent: "flex-end", marginLeft: summaryNode ? 0 : -row.gap }}>{summaryNode}</View>
    </FoldButton>;
    // The section's heading for screen readers wraps the button, as a disclosure's heading does.
    head = open && right ? <View style={{ flexDirection: "row", alignItems: "center" }}>
      <View accessibilityRole="header" style={{ flex: 1, minWidth: 0 }}>{button}</View>
      <View style={{ flexDirection: "row", alignItems: "center", paddingRight: compact ? 10 : 8, paddingTop: 2 }}>{right}</View>
    </View> : <View accessibilityRole="header">{button}</View>;
  }
  // In a tab (client/work-tabs.tsx) the tab names the card and is its fold: no title, no fold, only its own controls.
  if (tabbed) return <View {...({ dataSet: { pagedTop: "1" } } as object)} style={style}>
    {search ? <View style={[row, pad]}>{search}</View> : right && tabbed === "bar" ? <View style={{ position: "absolute", top: -(compact ? 44 : 36) - 1, right: compact ? 10 : 8, height: compact ? 44 : 36, flexDirection: "row", alignItems: "center", zIndex: 1 }}>{right}</View>
      : right ? <View style={[row, pad, { justifyContent: "flex-end" }]}>{right}</View> : null}
    {children}
  </View>;
  // dataSet: a paged list inside turns its page back to this card's header (client/paged-list.tsx, toListStart).
  // An open hint draws over the card's content and past its edge, so the card stops clipping and sits above its neighbours.
  return <View {...({ dataSet: { pagedTop: "1" } } as object)} style={[{ marginHorizontal: compact ? 16 : 12, marginTop: 12, borderRadius: 8, overflow: hintOpen ? "visible" : "hidden", zIndex: hintOpen ? 30 : undefined, backgroundColor: c.surface0 },
    accent ? { borderWidth: 1, borderColor: withAlpha(accent, 0.7) } : raised(c), style]}>
    <View style={{ zIndex: hintOpen ? 30 : undefined }}>{head}{!!hint && <HintBubble hint={help} text={hint} theme={theme} />}</View>
    {open && children}
  </View>;
}

export function Chip({ theme, label, color, icon }: { theme: Theme; label: string; color: string; icon?: string }) {
  return <View style={{ flexDirection: "row", alignItems: "center", gap: 4, paddingHorizontal: 6, paddingVertical: 1, borderRadius: 999, backgroundColor: tint(color, theme.colors) }}>
    {icon && <Icon name={icon} size={10} color={color} />}
    <Text numberOfLines={1} style={{ color, fontSize: 11, lineHeight: 16, fontWeight: "600", fontVariant: ["tabular-nums"] }}>{label}</Text>
  </View>;
}

/** A labelled switch. `value: null` means the real state is unknown and the control is disabled. */
export function Switch({ theme, label, value, onChange, disabled = false, accessibilityLabel, hint, compact = false }: { theme: Theme; label: string; value: boolean | null; onChange: (next: boolean) => void; disabled?: boolean; accessibilityLabel?: string; hint?: string; compact?: boolean }) {
  const c = theme.colors;
  const on = value === true;
  const inactive = disabled || value === null;
  return <Pressable accessibilityRole="switch" aria-checked={value === null ? "mixed" : on} accessibilityLabel={accessibilityLabel ?? label} accessibilityHint={hint}
    accessibilityState={{ checked: value === null ? "mixed" : on, disabled: inactive }} accessibilityValue={{ text: value === null ? "Unknown" : on ? "On" : "Off" }}
    disabled={inactive} onPress={() => onChange(!on)} hitSlop={compact ? 0 : 4}
    style={({ pressed }) => ({ minHeight: compact ? 44 : 28, minWidth: compact ? 44 : undefined, justifyContent: "center", flexDirection: "row", alignItems: "center", gap: 8, opacity: inactive ? 0.5 : pressed ? 0.8 : 1 })}>
    {label ? <Text numberOfLines={1} style={{ color: c.foregroundMuted, fontSize: 12, lineHeight: 16 }}>{label}</Text> : null}
    <View style={{ width: 30, height: 18, borderRadius: 9, backgroundColor: on ? c.accent : c.surface2, borderWidth: 1, borderColor: on ? c.accent : c.border, justifyContent: "center" }}>
      <View style={{ width: 12, height: 12, borderRadius: 6, marginLeft: value === null ? 8 : on ? 14 : 2, backgroundColor: on ? c.accentForeground : value === null ? c.border : c.foregroundMuted }} />
    </View>
  </Pressable>;
}

/** A row inside a card: hairline on top, hover tint when pressable. */
export function CardRow({ theme, onPress, accessibilityLabel, children, style, first = false, compact = false }: { theme: Theme; onPress?: () => void; accessibilityLabel?: string; children: ReactNode; style?: StyleProp<ViewStyle>; first?: boolean; compact?: boolean }) {
  const c = theme.colors;
  const base: ViewStyle = { paddingHorizontal: compact ? 14 : 12, paddingVertical: compact ? 12 : 9, borderTopWidth: first ? 0 : 1, borderTopColor: c.border };
  if (!onPress) return <View style={[base, style]}>{children}</View>;
  return <Pressable accessibilityRole="button" accessibilityLabel={accessibilityLabel} onPress={onPress}
    style={state => [base, { backgroundColor: state.pressed ? c.surface2 : (state as { hovered?: boolean }).hovered ? c.surface1 : "transparent" }, style]}>{children}</Pressable>;
}

/** The fold row that hides finished items: "3 merged · Show". */
export function FoldRow({ theme, label, open, onPress, icon, iconColor, compact = false }: { theme: Theme; label: string; open: boolean; onPress: () => void; icon: string; iconColor: string; compact?: boolean }) {
  const c = theme.colors;
  return <Pressable accessibilityRole="button" aria-expanded={open} accessibilityState={{ expanded: open }} accessibilityLabel={`${open ? "Hide" : "Show"} ${label}`} onPress={onPress}
    style={state => ({ flexDirection: "row", alignItems: "center", gap: 8, paddingHorizontal: compact ? 14 : 12, paddingVertical: 8, minHeight: compact ? 48 : undefined, borderTopWidth: 1, borderTopColor: c.border, backgroundColor: state.pressed ? c.surface2 : (state as { hovered?: boolean }).hovered ? c.surface1 : "transparent" })}>
    <View style={{ width: 16, alignItems: "center" }}><Icon name={icon} size={13} color={iconColor} /></View>
    <Text style={{ flex: 1, color: c.foregroundMuted, fontSize: 12, lineHeight: 17, fontWeight: "600", fontVariant: ["tabular-nums"] }}>{label}</Text>
    <Icon name={open ? "ChevronUp" : "ChevronDown"} size={14} color={c.foregroundMuted} />
  </Pressable>;
}

/**
 * Moves keyboard focus to the element with this DOM id once it renders (web only; native keeps its own focus). For
 * a control that removes itself, like Undo or Bring back now, so focus lands on what it restored instead of the page.
 */
export function focusSoon(id: string, tries = 20): void {
  const doc = (globalThis as { document?: { getElementById(id: string): { focus(): void } | null } }).document;
  if (Platform.OS !== "web" || !doc) return;
  const el = doc.getElementById(id);
  if (el) { el.focus(); return; }
  if (tries > 0) setTimeout(() => focusSoon(id, tries - 1), 50);
}
/** Web: the focus came from the keyboard (:focus-visible), so a click never draws the ring. */
export const keyboardFocus = () => { try { return !!(globalThis as { document?: { activeElement?: { matches?(q: string): boolean } | null } }).document?.activeElement?.matches?.(":focus-visible"); } catch { return true; } };
/** The keyboard focus ring: buttons ring outside (offset 2); list rows ring inside their own bounds (`inset`). */
export const focusRing = (focused: boolean | undefined, c: Colors, inset = false) => focused && Platform.OS === "web" && keyboardFocus()
  ? ({ outlineWidth: 2, outlineStyle: "solid", outlineColor: withAlpha(c.accent, 0.6), outlineOffset: inset ? -2 : 2 } as object) : {};
/** The DOM id of a Home row, for focusSoon. */
export const rowDomId = (key: string) => `follow-up-row-${key.replace(/[^\w-]/g, "_")}`;
