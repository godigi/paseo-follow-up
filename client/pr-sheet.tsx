import { checksState } from "../shared/pr-status";
import { openLinkQuietly } from "./open-link";
import { View } from "react-native";
import { Text } from "./text";
import { Icon, Modal, useToast } from "@getpaseo/plugin/client/ui";
import type { Pr, Workspace } from "../shared/model";
import { useRpc } from "@getpaseo/plugin/client";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { controlRpc } from "../shared/contracts";
import { compactPrStatus, graphitePrUrl, staleHint } from "../shared/presentation";
import { ago, prTone, stackOrder } from "../shared/attention";
import { Button, Chip, errorText, text, type Theme } from "./kit";
import { PrControls } from "./pr-controls";
import { DialogFrame } from "./dialog-frame";
import { toneColor } from "./theme";

function Fact({ icon, color, children, theme }: { icon: string; color?: string; children: React.ReactNode; theme: Theme }) {
  const c = theme.colors;
  return <View style={{ flexDirection: "row", gap: 9 }}>
    <View style={{ paddingTop: 2 }}><Icon name={icon} size={14} color={color ?? c.foregroundMuted} /></View>
    <Text selectable style={[text(c).meta, { flex: 1, color: color ?? c.foregroundMuted }]}>{children}</Text>
  </View>;
}

/** Everything about one PR, with its merge and reviewer controls. A sheet on phones, a dialog on desktop. */
export function PrSheet({ workspace: w, prKey, intent, theme, compact, browserReady, onClose }: { workspace: Workspace; prKey: string | null; intent: "merge" | "reviewers" | null; theme: Theme; compact: boolean; browserReady: boolean; onClose: () => void }) {
  const c = theme.colors; const t = text(c, compact);
  const pr = w.prs.find(p => p.key === prKey) ?? null;
  const s = pr?.snapshot;
  const open = (url: string) => openLinkQuietly(url, { workspaceId: w.id });
  const status = pr ? compactPrStatus(pr) : null;
  const tone = pr ? prTone(pr) : "unknown";
  const stack = pr ? stackOrder(w.prs.filter(p => p.stack === pr.stack)) : [];
  const parent = pr?.parent ? w.prs.find(p => p.key === pr.parent) : null;
  const reviewers = s?.reviewers?.complete ? [...new Set([...s.reviewers.requested, ...s.reviewers.teams.map(team => `team/${team}`), ...s.reviewers.reviewed])] : [];
  return <Modal title={pr ? `Pull request #${pr.number}` : "Pull request"} icon={<Icon name={tone === "merged" ? "GitMerge" : "GitPullRequest"} size={18} color={toneColor(c, tone)} />} open={!!pr} onOpenChange={next => { if (!next) onClose(); }}>
    {/* The links stay under the body in a short window (invariant 43, DialogFrame). */}
    <DialogFrame compact={compact} contentContainerStyle={{ padding: compact ? 16 : 20, gap: compact ? 16 : 14 }} footer={pr && <>
        {/* Phones: the links split the row evenly. GitHub-mode repositories have no Graphite link; GitHub is the link. */}
        <View style={{ flexDirection: "row", flexWrap: compact ? "nowrap" : "wrap", gap: 8, paddingTop: 12, borderTopWidth: 1, borderTopColor: c.border, marginHorizontal: compact ? 16 : 20, paddingBottom: compact ? 24 : 20 }}>
          {s?.prWorkflow !== "github" && <View style={compact ? { flex: 1 } : undefined}><Button theme={theme} compact={compact} grow={compact} icon="ExternalLink" title="Open in Graphite" accessibilityLabel={`Open ${pr.repo} pull request ${pr.number} in Graphite`} onPress={() => open(graphitePrUrl(pr))} /></View>}
          {s?.url && s.prWorkflow === "github" && <View style={compact ? { flex: 1 } : undefined}><Button theme={theme} compact={compact} grow={compact} icon="ExternalLink" title="Open on GitHub" accessibilityLabel={`Open ${pr.repo} pull request ${pr.number} on GitHub`} onPress={() => open(s.url)} /></View>}
          {s?.url && s.prWorkflow !== "github" && <View style={compact ? { flex: 1 } : undefined}><Button theme={theme} compact={compact} grow={compact} kind={compact ? "secondary" : "ghost"} icon="Github" title="GitHub" accessibilityLabel={`Open ${pr.repo} pull request ${pr.number} on GitHub`} onPress={() => open(s.url)} /></View>}
        </View>
      </>}>
      {pr && <>
        <View style={{ gap: 6 }}>
          <Text selectable style={compact ? t.title : [t.title, { fontSize: 16, lineHeight: 22 }]}>{s?.title ?? `${pr.repo} pull request`}</Text>
          <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 8 }}>
            {status && <Chip theme={theme} label={status.label} color={toneColor(c, tone === "pending" || tone === "draft" ? "unknown" : tone)} />}
            <Text style={t.meta}>{pr.repo} · {pr.stack}{stack.length > 1 ? ` · ${stack.indexOf(pr) + 1} of ${stack.length}` : ""}</Text>
          </View>
        </View>
        <View style={{ gap: 8 }}>
          {/* A known status stays; a failed read after it only makes the Checked line say how old it is. */}
          {pr.error && !s?.complete && <Fact theme={theme} icon="TriangleAlert" color={c.statusWarning}>{pr.error}</Fact>}
          {parent && <Fact theme={theme} icon="CornerLeftDown">Stacked on #{parent.number} · {parent.snapshot?.title ?? parent.stack}</Fact>}
          {s?.conflict && <Fact theme={theme} icon="TriangleAlert" color={c.statusDanger}>Conflicts with its base branch</Fact>}
          {!!s?.failedChecks.length && <Fact theme={theme} icon="CircleX" color={c.statusDanger}>Required checks failed: {s.failedChecks.join(", ")}</Fact>}
          {!!s?.otherFailedChecks?.length && <Fact theme={theme} icon="CircleX" color={c.statusWarning}>Optional checks failed (not required to merge): {s.otherFailedChecks.join(", ")}</Fact>}
          {s?.state === "OPEN" && checksState(s) === "running" && <Fact theme={theme} icon="LoaderCircle">Required checks are still running</Fact>}
          {s?.state === "OPEN" && checksState(s) === "not-started" && <Fact theme={theme} icon="CircleDashed">Required checks haven't started on this PR</Fact>}
          {!!s?.threads.length && <Fact theme={theme} icon="MessageSquare" color={c.statusWarning}>{s.threads.length} unresolved review thread{s.threads.length === 1 ? "" : "s"}</Fact>}
          {s?.reviewDecision === "CHANGES_REQUESTED" && <Fact theme={theme} icon="MessageSquareWarning" color={c.statusWarning}>Changes requested</Fact>}
          {reviewers.length > 0 && <Fact theme={theme} icon="Users">Reviewers: {reviewers.join(", ")}</Fact>}
          {s?.deployment?.environment && <Fact theme={theme} icon="Rocket">{s.deployment.evidence}</Fact>}
          {s?.observedAt && <Fact theme={theme} icon="Clock">{staleHint(pr, ago) ?? `Checked ${ago(s.observedAt)}`}</Fact>}
        </View>
        {s?.state === "OPEN" && <View style={{ paddingTop: 12, borderTopWidth: 1, borderTopColor: c.border }}>
          <PrControls key={`${pr.key}:${intent ?? ""}`} pr={pr} workspace={w} theme={theme} compact={compact} browserReady={browserReady} intent={intent} />
        </View>}
      </>}
    </DialogFrame>
  </Modal>;
}

/**
 * One PR inline (the new view's reader, client/view-r.tsx): the same facts, controls and links as the sheet, drawn in the flow.
 */
export function PrDetail({ workspace: w, prKey, intent, theme, compact, browserReady }: { workspace: Workspace; prKey: string; intent: "merge" | "reviewers" | null; theme: Theme; compact: boolean; browserReady: boolean }) {
  const c = theme.colors; const t = text(c, compact);
  const pr = w.prs.find(p => p.key === prKey) ?? null;
  const s = pr?.snapshot;
  const open = (url: string) => openLinkQuietly(url, { workspaceId: w.id });
  const status = pr ? compactPrStatus(pr) : null;
  const tone = pr ? prTone(pr) : "unknown";
  const stack = pr ? stackOrder(w.prs.filter(p => p.stack === pr.stack)) : [];
  const parent = pr?.parent ? w.prs.find(p => p.key === pr.parent) : null;
  const reviewers = s?.reviewers?.complete ? [...new Set([...s.reviewers.requested, ...s.reviewers.teams.map(team => `team/${team}`), ...s.reviewers.reviewed])] : [];
  if (!pr) return null;
  return <View style={{ gap: compact ? 16 : 14 }}>
    <View style={{ gap: 6 }}>
          <Text selectable style={compact ? t.title : [t.title, { fontSize: 16, lineHeight: 22 }]}>{s?.title ?? `${pr.repo} pull request`}</Text>
          <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 8 }}>
            {status && <Chip theme={theme} label={status.label} color={toneColor(c, tone === "pending" || tone === "draft" ? "unknown" : tone)} />}
            <Text style={t.meta}>{pr.repo} · {pr.stack}{stack.length > 1 ? ` · ${stack.indexOf(pr) + 1} of ${stack.length}` : ""}</Text>
          </View>
        </View>
        <View style={{ gap: 8 }}>
          {/* A known status stays; a failed read after it only makes the Checked line say how old it is. */}
          {pr.error && !s?.complete && <Fact theme={theme} icon="TriangleAlert" color={c.statusWarning}>{pr.error}</Fact>}
          {parent && <Fact theme={theme} icon="CornerLeftDown">Stacked on #{parent.number} · {parent.snapshot?.title ?? parent.stack}</Fact>}
          {s?.conflict && <Fact theme={theme} icon="TriangleAlert" color={c.statusDanger}>Conflicts with its base branch</Fact>}
          {!!s?.failedChecks.length && <Fact theme={theme} icon="CircleX" color={c.statusDanger}>Required checks failed: {s.failedChecks.join(", ")}</Fact>}
          {/* Each failing optional check with Add to repairs (invariant 222): a required one is repaired already. */}
          {s?.state === "OPEN" && (s.otherFailedChecks ?? []).map(check => <View key={check} style={{ flexDirection: "row", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
            <View style={{ flex: 1, minWidth: 180 }}><Fact theme={theme} icon="CircleX" color={c.statusWarning}>Optional check failed (not required to merge): {check}</Fact></View>
            <AddToRepairs workspace={w} pr={pr} check={check} theme={theme} compact={compact} />
          </View>)}
          {s?.state === "OPEN" && checksState(s) === "running" && <Fact theme={theme} icon="LoaderCircle">Required checks are still running</Fact>}
          {s?.state === "OPEN" && checksState(s) === "not-started" && <Fact theme={theme} icon="CircleDashed">Required checks haven't started on this PR</Fact>}
          {!!s?.threads.length && <Fact theme={theme} icon="MessageSquare" color={c.statusWarning}>{s.threads.length} unresolved review thread{s.threads.length === 1 ? "" : "s"}</Fact>}
          {s?.reviewDecision === "CHANGES_REQUESTED" && <Fact theme={theme} icon="MessageSquareWarning" color={c.statusWarning}>Changes requested</Fact>}
          {reviewers.length > 0 && <Fact theme={theme} icon="Users">Reviewers: {reviewers.join(", ")}</Fact>}
          {s?.deployment?.environment && <Fact theme={theme} icon="Rocket">{s.deployment.evidence}</Fact>}
          {s?.observedAt && <Fact theme={theme} icon="Clock">{staleHint(pr, ago) ?? `Checked ${ago(s.observedAt)}`}</Fact>}
        </View>
        {s?.state === "OPEN" && <View style={{ paddingTop: 12, borderTopWidth: 1, borderTopColor: c.border }}>
          <PrControls key={`${pr.key}:${intent ?? ""}`} pr={pr} workspace={w} theme={theme} compact={compact} browserReady={browserReady} intent={intent} />
        </View>}
    <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
      {s?.prWorkflow !== "github" && <View style={compact ? { flex: 1 } : undefined}><Button theme={theme} compact={compact} grow={compact} icon="ExternalLink" title="Open in Graphite" accessibilityLabel={`Open ${pr.repo} pull request ${pr.number} in Graphite`} onPress={() => open(graphitePrUrl(pr))} /></View>}
          {s?.url && s.prWorkflow === "github" && <View style={compact ? { flex: 1 } : undefined}><Button theme={theme} compact={compact} grow={compact} icon="ExternalLink" title="Open on GitHub" accessibilityLabel={`Open ${pr.repo} pull request ${pr.number} on GitHub`} onPress={() => open(s.url)} /></View>}
          {s?.url && s.prWorkflow !== "github" && <View style={compact ? { flex: 1 } : undefined}><Button theme={theme} compact={compact} grow={compact} kind={compact ? "secondary" : "ghost"} icon="Github" title="GitHub" accessibilityLabel={`Open ${pr.repo} pull request ${pr.number} on GitHub`} onPress={() => open(s.url)} /></View>}
    </View>
  </View>;
}

/**
 * Add to repairs beside a failing optional check (invariant 222): the same follow.control the add_repair tool runs. A
 * required check is repaired already, so only optional ones carry it; one already added says so.
 */
export function AddToRepairs({ workspace: w, pr, check, theme, compact }: { workspace: Workspace; pr: Pr; check: string; theme: Theme; compact: boolean }) {
  const control = useRpc(controlRpc); const toast = useToast(); const cache = useQueryClient();
  const added = !!pr.repairChecks?.includes(check);
  const run = useMutation({ mutationFn: () => control({ workspaceId: w.id, repairCheck: { prKey: pr.key, check } }),
    onSuccess: () => { toast.show(`${check} is in the next message to the main agent`, { variant: "success" }); void cache.invalidateQueries({ queryKey: ["follow-up"] }); }, onError: e => toast.error(errorText(e)) });
  if (added || run.isSuccess) return <Text style={[text(theme.colors, compact).small, { flexShrink: 0 }]}>In repairs</Text>;
  return <Button theme={theme} compact={compact} kind="ghost" icon="Wrench" title="Add to repairs" accessibilityLabel={`Add ${check} to the repairs for #${pr.number}`} loading={run.isPending} onPress={() => run.mutate()} />;
}

