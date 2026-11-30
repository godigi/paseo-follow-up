import { createContext, useContext, type ReactNode } from "react";
import { useOpenLink } from "./open-link";
import { Platform, StyleSheet, View, type StyleProp, type TextStyle } from "react-native";
import { Text } from "./text";
import { linkify, type NumberedPr } from "../shared/links";
import { highlightRuns, type Range } from "../shared/search";
import { withAlpha, type Colors } from "./theme";
import { hasImage, imageAt, looksLikeMarkdown, parseMarkdown, type MdBlock, type MdSpan } from "../shared/markdown";
import { ImageChip, TextImage } from "./text-image";

/** A search hit's words: the hit colour, semibold, on a light warning tint (Home's rows, the sidebar filter, section search). */
export const hitStyle = (c: Colors): TextStyle => ({ color: c.foreground, fontWeight: "600", backgroundColor: withAlpha(c.statusWarning, 0.22), borderRadius: 2 });
/**
 * `text` with `ranges` (offsets into the whole string, starting at `at`) marked in the hit style: the one highlighter
 * for search hits (Home's rows through `marks`, section search through RichText's `marks`).
 */
export function marked(text: string, at: number, ranges: readonly Range[], c: Colors): ReactNode {
  const local = ranges.filter(r => r[1] > at && r[0] < at + text.length).map(r => [Math.max(0, r[0] - at), Math.min(text.length, r[1] - at)] as Range);
  if (!local.length) return text;
  return highlightRuns(text, local).map((r, i) => r.hit ? <Text key={i} style={hitStyle(c)}>{r.text}</Text> : r.text);
}

const PrLinks = createContext<ReadonlyMap<number, NumberedPr> | undefined>(undefined);
/**
 * The tracked PRs a bare "#1630" stands for, for every RichText inside (shared/presentation.ts prLinksByNumber). Each
 * surface that shows one workspace wraps itself in this, so its titles, details and briefs link the PRs they name.
 */
export function PrLinksProvider({ prs, children }: { prs: ReadonlyMap<number, NumberedPr> | undefined; children: ReactNode }) {
  return <PrLinks.Provider value={prs}>{children}</PrLinks.Provider>;
}

// Web: a long URL has no spaces to wrap at, so let it break anywhere rather than push the sheet sideways.
const wrap: TextStyle = Platform.OS === "web" ? { overflowWrap: "anywhere", wordBreak: "break-word" } as unknown as TextStyle : {};

/** One link: underlined, an anchor on web (Tab reaches it, Enter opens it), opened through Paseo's one link opener. */
function LinkRun({ url, label, linkColor, open, children }: { url: string; label?: string; linkColor?: string; open: (url: string) => void; children: ReactNode }) {
  return <Text accessibilityRole="link" accessibilityLabel={label ?? `Open ${typeof children === "string" ? children : url}`} accessibilityHint="Opens in your browser"
    // Web: an anchor, so Tab reaches it and Enter opens it; the click opens it through Paseo, not this page.
    {...(Platform.OS === "web" ? { href: url, hrefAttrs: { target: "_blank", rel: "noopener noreferrer" } } : {})}
    onPress={(e: { preventDefault?: () => void; stopPropagation?: () => void }) => { e?.preventDefault?.(); e?.stopPropagation?.(); open(url); }}
    style={[{ textDecorationLine: "underline" }, linkColor ? { color: linkColor } : null]}>{children}</Text>;
}

/**
 * Text an agent or the developer wrote: a question, an option, a brief, a task's evidence, a Done summary, a batch
 * result. The one way Follow-up renders it (tests/rich-text.test.ts fails on a plain <Text> around such a field), so a
 * URL or `owner/repo#123` anywhere in it is a link: underlined, keyboard-focusable on web, opened in the browser.
 *
 * Every RichText reads the text as the Markdown agents write (shared/markdown.ts, `agent-text-renders-its-markdown`):
 * inline code, bold, italic, links, lists, code blocks, quotes and paragraphs, never HTML and never a raw mark. Short
 * text (`plain`, a search hit's `marks`, or `numberOfLines` of 3 or fewer without `markdown`) stays one <Text> that
 * clamps exactly: the inline marks styled, blocks run together on its lines. Longer text, and any text given
 * `markdown`, lays out its blocks, and `numberOfLines` then bounds the whole block, not one line of text.
 *
 * `plain` keeps the text inert, for a one-line title inside a row that is itself pressable (a link inside a row's tap
 * target is a trap); the row opens a surface that shows the same text with its links.
 *
 * `markdown` passes the theme's colours for code tints, quote and rule lines; without it they use a neutral tint that
 * reads on light and dark.
 */
export function RichText({ children, style, linkColor, numberOfLines, selectable, plain = false, accessibilityRole, tooltip, marks, markdown }: {
  children: string | null | undefined; style?: StyleProp<TextStyle>; linkColor?: string; numberOfLines?: number; selectable?: boolean; plain?: boolean; accessibilityRole?: "header" | "text"; tooltip?: string;
  /** A search hit's matched words (offsets into `children`), highlighted in place; links stay links. */
  marks?: { ranges: readonly Range[]; colors: Colors };
  /** Render Markdown, in these colours (code tints, quote and rule lines). */
  markdown?: Colors;
}) {
  const prs = useContext(PrLinks);
  const open = useOpenLink();
  // An image (`![alt](src)`) is a thumbnail where the text has room for one, else an inline chip: never its raw link.
  const thumbs = !plain && (numberOfLines === undefined || numberOfLines >= THUMB_LINES);
  if (looksLikeMarkdown(children ?? "")) {
    const p: MdProps = { style, linkColor, selectable, colors: markdown, prs, open, thumbs, plain };
    if (plain || marks?.ranges.length || (!markdown && numberOfLines !== undefined && numberOfLines <= INLINE_LINES)) {
      return <InlineMarkdown source={children ?? ""} numberOfLines={numberOfLines} accessibilityRole={accessibilityRole} tooltip={tooltip} marks={marks} {...p} />;
    }
    return <MarkdownText source={children ?? ""} numberOfLines={numberOfLines} {...p} />;
  }
  if (hasImage(children ?? "")) {
    const parts = imageParts(children ?? "");
    if (thumbs) {
      return <View style={{ gap: 6, minWidth: 0, alignSelf: "stretch" }}>{parts.map((part, i) => typeof part === "string"
        ? (part.trim() ? <RichText key={i} style={style} linkColor={linkColor} selectable={selectable} accessibilityRole={accessibilityRole}>{part.trim()}</RichText> : null)
        : <TextImage key={i} alt={part.alt} src={part.src} colors={markdown} linkColor={linkColor} open={open} style={style} />)}</View>;
    }
    return <Text style={[style, wrap]} numberOfLines={numberOfLines} selectable={selectable} accessibilityRole={accessibilityRole} {...(tooltip && Platform.OS === "web" ? { title: tooltip } as object : {})}>
      {parts.map((part, i) => typeof part === "string"
        ? (plain ? part : linkify(part, prs).map((r, j) => r.url ? <LinkRun key={`${i}.${j}`} url={r.url} label={r.label ?? `Open ${r.text}`} linkColor={linkColor} open={open}>{r.text}</LinkRun> : r.text))
        : <ImageChip key={i} alt={part.alt} src={part.src} colors={markdown} linkColor={linkColor} open={plain ? undefined : open} style={style} />)}
    </Text>;
  }
  const runs = linkify(children ?? "", prs);
  // Marks need each run's offset; a linkify that rewrote the text (it never does today) leaves them out.
  const exact = runs.map(r => r.text).join("") === (children ?? "");
  const mark = marks?.ranges.length && exact ? marks : null;
  let at = 0;
  const offsets = runs.map(r => { const o = at; at += r.text.length; return o; });
  const linked = !plain && runs.some(r => r.url);
  return <Text style={[style, linked ? wrap : null]} numberOfLines={numberOfLines} selectable={selectable} accessibilityRole={accessibilityRole} {...(tooltip && Platform.OS === "web" ? { title: tooltip } as object : {})}>
    {linked ? runs.map((r, i) => r.url
      ? <LinkRun key={i} url={r.url} label={r.label ?? `Open ${r.text}`} linkColor={linkColor} open={open}>{mark ? marked(r.text, offsets[i], mark.ranges, mark.colors) : r.text}</LinkRun>
      : mark ? <Text key={i}>{marked(r.text, offsets[i], mark.ranges, mark.colors)}</Text> : r.text) : mark ? marked(children ?? "", 0, mark.ranges, mark.colors) : children ?? ""}
  </Text>;
}

/** Text clamped to this many lines or fewer stays one <Text> (InlineMarkdown), so a row's title or detail line clamps exactly. */
const INLINE_LINES = 3;

/** Below this many lines (and in `plain`) an image is a chip, so a clamped line never grows a thumbnail's height. */
const THUMB_LINES = 4;

/** The text split around its images: plain strings and `{ alt, src }`, in order. */
function imageParts(text: string): (string | { alt: string; src: string })[] {
  const out: (string | { alt: string; src: string })[] = [];
  let i = 0; let from = 0;
  while ((i = text.indexOf("![", i)) >= 0) {
    const img = i > 0 && text[i - 1] === "\\" ? null : imageAt(text, i);
    if (!img) { i += 2; continue; }
    if (i > from) out.push(text.slice(from, i));
    out.push({ alt: img.alt, src: img.src });
    i = from = img.end;
  }
  if (from < text.length) out.push(text.slice(from));
  return out;
}

// ---------- Markdown ----------

/** The code font for inline code and code blocks in agent text. */
// Named Linux fonts before the generic: Chromium on Linux skips ui-monospace, SFMono-Regular and Menlo, and a machine's
// generic monospace can be a proportional CJK sans (it was on the render VM).
export const monoFamily = Platform.OS === "ios" ? "Menlo" : Platform.OS === "android" ? "monospace" : 'ui-monospace, SFMono-Regular, Menlo, Consolas, "DejaVu Sans Mono", "Liberation Mono", monospace';

// Web: a code block keeps its line breaks and indentation, and a long line wraps inside the step instead of pushing it wider.
const preWrap: TextStyle = Platform.OS === "web" ? { whiteSpace: "pre-wrap", overflowWrap: "anywhere", wordBreak: "break-word" } as unknown as TextStyle : {};
/** Roughly how many lines a paragraph takes, to spend `numberOfLines` across blocks (a guess; the last block clamps exactly). */
const CHARS_PER_LINE = 60; // shared/turn-clamp.ts overflows() counts the same, so Show more and the cut agree

type MdProps = { style?: StyleProp<TextStyle>; linkColor?: string; selectable?: boolean; colors: Colors | undefined; prs: ReadonlyMap<number, NumberedPr> | undefined; open: (url: string) => void; thumbs?: boolean; plain?: boolean };

/** Tints for code, quotes and rules: the theme's when the caller passed it, else a grey that reads on light and dark. */
const NEUTRAL = "#8a8a8a";
const tintOf = (c: Colors | undefined, alpha: number) => withAlpha(c?.foregroundMuted ?? NEUTRAL, alpha);
const lineOf = (c: Colors | undefined) => withAlpha(c?.border ?? NEUTRAL, c ? 0.8 : 0.45);

/** Spans inside one <Text>: styled runs, Markdown links, and bare URLs or PR refs linked by shared/links.ts (`plain`: no links, the words only). */
function Spans({ spans, colors: c, linkColor, prs, open, style, plain, mark }: { spans: MdSpan[]; mark?: (text: string, i: number) => ReactNode } & MdProps) {
  // Inline code a step smaller than the words around it (a 17 px title, 13 px meta), never a fixed 12 beside them.
  const around = StyleSheet.flatten(style)?.fontSize;
  const codeSize = typeof around === "number" ? Math.max(11, Math.round(around * 0.9)) : 12;
  return <>{spans.map((s, i) => {
    if (s.image) return <ImageChip key={i} alt={s.text} src={s.image} colors={c} linkColor={linkColor} open={plain ? undefined : open} style={style} />;
    const look: TextStyle = {
      // A one-line row's code keeps regular weight: semibold on a tint reads as a search hit there (hitStyle).
      ...(s.bold && !(plain && s.code) ? { fontWeight: "600" } : null),
      ...(s.italic ? { fontStyle: "italic" } : null),
      ...(s.strike ? { textDecorationLine: "line-through" } : null),
      ...(s.code ? { fontFamily: monoFamily, fontSize: codeSize, backgroundColor: tintOf(c, 0.16), borderRadius: 3, ...(Platform.OS === "web" ? { paddingHorizontal: 3 } : null) } : null),
    };
    const words = mark ? mark(s.text, i) : s.text;
    if (plain) return Object.keys(look).length || mark ? <Text key={i} style={look}>{words}</Text> : s.text;
    if (s.url) return <Text key={i} style={look}><LinkRun url={s.url} linkColor={linkColor} open={open}>{s.text}</LinkRun></Text>;
    const runs = s.code ? [{ text: s.text } as { text: string; url?: string; label?: string }] : linkify(s.text, prs);
    if (!runs.some(r => r.url)) return Object.keys(look).length || mark ? <Text key={i} style={look}>{words}</Text> : s.text;
    return <Text key={i} style={look}>{runs.map((r, j) => r.url ? <LinkRun key={j} url={r.url} label={r.label ?? `Open ${r.text}`} linkColor={linkColor} open={open}>{r.text}</LinkRun> : r.text)}</Text>;
  })}</>;
}

/**
 * Spans with a thumbnail among them (`thumbs`): the words before and after each image as their own <Text>, the image
 * on its own line between them. Without one, null: the caller keeps its one <Text>.
 */
function SpanBlock({ spans, textStyle, numberOfLines, ...p }: { spans: MdSpan[]; textStyle: StyleProp<TextStyle>; numberOfLines?: number } & MdProps) {
  if (!p.thumbs || !spans.some(s => s.image)) return null;
  const groups: (MdSpan[] | MdSpan)[] = [];
  for (const s of spans) {
    if (s.image) groups.push(s);
    else { const last = groups[groups.length - 1]; if (Array.isArray(last)) last.push(s); else groups.push([s]); }
  }
  return <View style={{ gap: 6, minWidth: 0, flex: 1, alignSelf: "stretch" }}>{groups.map((g, i) => Array.isArray(g)
    ? (g.some(s => s.text.trim()) ? <Text key={i} style={textStyle} numberOfLines={numberOfLines} selectable={p.selectable}><Spans spans={trimEnds(g)} {...p} /></Text> : null)
    : <TextImage key={i} alt={g.text} src={g.image!} colors={p.colors} linkColor={p.linkColor} open={p.open} style={p.style} />)}</View>;
}
/** A run's leading and trailing spaces and line breaks dropped (they sat against an image now on its own line). */
function trimEnds(spans: MdSpan[]): MdSpan[] {
  const out = spans.map(s => ({ ...s }));
  if (out.length) out[0]!.text = out[0]!.text.replace(/^\s+/, "");
  if (out.length) out[out.length - 1]!.text = out[out.length - 1]!.text.replace(/\s+$/, "");
  return out.filter(s => s.text);
}

/**
 * Short text as one <Text>: every block's spans in order, one block per line (one line: a space between them), a list
 * item after its marker, a code block as inline code. A search hit's `marks` (offsets into the source) highlight the
 * span words they cover.
 */
function InlineMarkdown({ source, numberOfLines, accessibilityRole, tooltip, marks, ...p }: { source: string; numberOfLines?: number; accessibilityRole?: "header" | "text"; tooltip?: string; marks?: { ranges: readonly Range[]; colors: Colors } } & MdProps) {
  const spans = flatSpans(parseMarkdown(source), numberOfLines === 1 || !!p.plain ? " " : "\n");
  // Each span's words sit in the source in order (escapes aside), so a span's offset is where its words next appear.
  let at = 0;
  const offsets = spans.map(s => { const o = s.image ? -1 : source.indexOf(s.text, at); if (o >= 0) at = o + s.text.length; return o; });
  const mark = marks?.ranges.length ? (text: string, i: number) => offsets[i]! >= 0 ? marked(text, offsets[i]!, marks.ranges, marks.colors) : text : undefined;
  return <Text style={[p.style, wrap]} numberOfLines={numberOfLines} selectable={p.selectable} accessibilityRole={accessibilityRole} {...(tooltip && Platform.OS === "web" ? { title: tooltip } as object : {})}>
    <Spans spans={spans} mark={mark} {...p} />
  </Text>;
}

/** Blocks to one span list for InlineMarkdown, `sep` between blocks and list items. */
function flatSpans(blocks: MdBlock[], sep: string): MdSpan[] {
  const out: MdSpan[] = [];
  const add = (spans: MdSpan[]) => { if (out.length) out.push({ text: sep }); out.push(...spans); };
  for (const b of blocks) {
    switch (b.kind) {
      case "paragraph": case "heading": add(b.spans); break;
      case "list": for (const it of b.items) add([{ text: `${it.marker} ` }, ...it.spans]); break;
      case "code": add([{ text: sep === " " ? b.text.replace(/\s*\n\s*/g, " ") : b.text, code: true }]); break;
      case "quote": add(flatSpans(b.blocks, sep)); break;
      case "rule": break;
    }
  }
  return out;
}

function MarkdownText({ source, numberOfLines, ...p }: { source: string; numberOfLines?: number } & MdProps) {
  const blocks = parseMarkdown(source);
  // One paragraph stays one <Text>, so it sits inline like plain RichText and clamps exactly.
  if (blocks.length === 1 && blocks[0]!.kind === "paragraph" && !(p.thumbs && blocks[0]!.spans.some(s => s.image))) {
    return <Text style={[p.style, wrap]} numberOfLines={numberOfLines} selectable={p.selectable}><Spans spans={blocks[0]!.spans} {...p} /></Text>;
  }
  return <View style={{ gap: 6, minWidth: 0, alignSelf: "stretch" }}>{renderBlocks(blocks, numberOfLines ?? Infinity, p).nodes}</View>;
}

const lines = (t: string) => t.split("\n").reduce((n, l) => n + Math.max(1, Math.ceil(l.length / CHARS_PER_LINE)), 0);
const spanText = (spans: MdSpan[]) => spans.map(s => s.text).join("");
/**
 * Lines a span list takes: its words. A thumbnail is drawn outside the budget, never cut, so a clamped message shows
 * its image whole and never a "…" that only stands for the image (shared/turn-clamp.ts overflows counts the same).
 */
const spanLines = (spans: MdSpan[], thumbs?: boolean) => { const words = spans.filter(s => !(thumbs && s.image)); return words.some(s => s.text.trim()) || !thumbs ? lines(spanText(words)) : 0; };

/**
 * Blocks until `budget` lines are spent (estimated, CHARS_PER_LINE); a block that would pass it is cut to what's left
 * and ends in "…", so a reply cut between blocks says so. Returns the lines used, for a quote inside a quote.
 */
function renderBlocks(blocks: MdBlock[], budget: number, p: MdProps, muted = false): { nodes: ReactNode[]; used: number; cut: boolean } {
  const c = p.colors;
  const base: StyleProp<TextStyle> = [p.style, wrap, muted ? (c ? { color: c.foregroundMuted } : { opacity: 0.75 }) : null];
  const out: ReactNode[] = [];
  const bounded = Number.isFinite(budget);
  let left = budget;
  let cut = false;
  for (let i = 0; i < blocks.length; i++) {
    if (left <= 0) { cut = true; break; }
    const b = blocks[i]!;
    switch (b.kind) {
      case "paragraph": case "heading": {
        const n = spanLines(b.spans, p.thumbs && b.kind === "paragraph");
        const block = b.kind === "paragraph" ? SpanBlock({ spans: b.spans, textStyle: base, numberOfLines: bounded ? left : undefined, ...p }) : null;
        if (block) { out.push(<View key={i} style={{ minWidth: 0 }}>{block}</View>); if (n > left) cut = true; left -= n; break; }
        out.push(<Text key={i} accessibilityRole={b.kind === "heading" ? "header" : undefined} style={[base, b.kind === "heading" ? { fontWeight: "600" } : null]} numberOfLines={bounded ? left : undefined} selectable={p.selectable}><Spans spans={b.spans} {...p} /></Text>);
        if (n > left) cut = true;
        left -= n; break;
      }
      case "list": {
        const rows: ReactNode[] = [];
        for (let j = 0; j < b.items.length; j++) {
          if (left <= 0) { cut = true; break; }
          const it = b.items[j]!;
          const n = spanLines(it.spans, p.thumbs);
          const block = SpanBlock({ spans: it.spans, textStyle: base, numberOfLines: bounded ? left : undefined, ...p });
          rows.push(<View key={j} style={{ flexDirection: "row", gap: 6, paddingLeft: it.depth * 14, minWidth: 0 }}>
            <Text style={[base, { flexShrink: 0, minWidth: b.ordered ? 18 : 10 }, c ? { color: c.foregroundMuted } : { opacity: 0.75 }]}>{it.marker}</Text>
            {block ?? <Text style={[base, { flex: 1, minWidth: 0 }]} numberOfLines={bounded ? left : undefined} selectable={p.selectable}><Spans spans={it.spans} {...p} /></Text>}
          </View>);
          if (n > left) cut = true;
          left -= n;
        }
        out.push(<View key={i} accessibilityRole="list" style={{ gap: 2, minWidth: 0 }}>{rows}</View>);
        break;
      }
      case "code": {
        const all = b.text.split("\n");
        const shown = bounded ? all.slice(0, Math.max(1, left)) : all;
        out.push(<View key={i} style={{ minWidth: 0, borderRadius: 6, paddingHorizontal: 8, paddingVertical: 6, backgroundColor: tintOf(c, 0.1), borderWidth: 1, borderColor: lineOf(c) }}>
          <Text selectable style={[c ? { color: c.foreground } : p.style, { fontFamily: monoFamily, fontSize: 12, lineHeight: 17 }, preWrap]}>{shown.join("\n") + (shown.length < all.length ? "\n…" : "")}</Text>
        </View>);
        if (shown.length < all.length) return { nodes: out, used: budget, cut: false }; // the block already says "…"
        left -= lines(b.text); break;
      }
      case "quote": {
        const inner = renderBlocks(b.blocks, left, p, true);
        out.push(<View key={i} style={{ minWidth: 0, borderLeftWidth: 2, borderLeftColor: tintOf(c, 0.4), paddingLeft: 8, gap: 4 }}>{inner.nodes}</View>);
        if (inner.cut) return { nodes: out, used: budget, cut: false };
        left -= inner.used; break;
      }
      case "rule": out.push(<View key={i} style={{ height: 1, backgroundColor: lineOf(c), marginVertical: 2 }} />); left -= 1; break;
    }
  }
  // Cut between blocks (or a block cut short): one muted "…" so the reply doesn't look complete.
  if (cut && !muted) out.push(<Text key="more" accessibilityLabel="More below" style={[base, c ? { color: c.foregroundMuted } : { opacity: 0.75 }]}>…</Text>);
  return { nodes: out, used: budget - Math.max(0, left), cut };
}
