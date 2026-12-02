import { View } from "react-native";
import { Text } from "./text";
import { Icon, useToast } from "@getpaseo/plugin/client/ui";
import { useRpc } from "@getpaseo/plugin/client";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { sendRpc } from "../shared/contracts";
import { askBlocker } from "../shared/attention";
import { FINISH_ASK, FINISH_WORD, NOT_DECLARED, finishCheck, repliedBatch } from "../shared/status";
import { age } from "../shared/inbox";
import type { ListWorkspace as Workspace } from "../shared/list";
import { Button, errorText, text, type Theme } from "./kit";
import { overviewKey, workspaceKey } from "./keys";
import { RichText } from "./rich-text";
import { toastSent } from "./needs-you";

/**
 * Finished work without a Done, in the workspace view (a-done-check-never-demands-a-click): a quiet notice, never
 * amber, which is Needs you's alone. Ready to finish offers Ask to finish; after an ask the agent answered without
 * declare_done it reads Done not declared with the agent's reason and Ask again (a-settled-done-check-is-not-asked-again).
 */
export function FinishNotice({ workspace: w, theme, compact, now, openAgent }: { workspace: Workspace; theme: Theme; compact: boolean; now: number; openAgent?: (agentId: string) => void }) {
  const c = theme.colors; const t = text(c, compact);
  const send = useRpc(sendRpc); const cache = useQueryClient(); const toast = useToast();
  const refresh = () => { void cache.invalidateQueries({ queryKey: workspaceKey(w.id) }); void cache.invalidateQueries({ queryKey: overviewKey }); };
  const ask = useMutation({ mutationFn: (batchId: string) => send({ workspaceId: w.id, batchId }),
    onSuccess: (result, batchId) => { toastSent(toast, repliedBatch(result, batchId)); refresh(); }, onError: e => { toast.error(errorText(e)); refresh(); } });
  const check = finishCheck(w, now);
  if (!check) return null;
  const missed = check.state === "not-declared" ? check : null;
  const blocker = askBlocker(w, check.batchId);
  const since = missed?.at ? age(missed.at, now) : "";
  return <View style={{ marginHorizontal: compact ? 16 : 12, marginTop: 12, borderRadius: 8, borderWidth: 1, borderColor: c.border, padding: compact ? 14 : 12, gap: 8 }}>
    <View style={{ flexDirection: "row", alignItems: "center", gap: compact ? 8 : 7 }}>
      <Icon name="ListChecks" size={compact ? 16 : 14} color={c.foregroundMuted} />
      <Text accessibilityRole="header" style={[t.label, { flexShrink: 1, color: c.foreground }]}>{missed ? NOT_DECLARED : FINISH_WORD}</Text>
      {!!since && <Text style={t.meta}>{since}</Text>}
    </View>
    {missed?.reason ? <RichText linkColor={c.foreground} numberOfLines={6} selectable style={[t.body, { color: c.foreground }]}>{missed.reason}</RichText> : null}
    <Text style={t.meta}>{!missed ? `When you're ready, ${FINISH_ASK}.` : missed.exhausted ? "Asked three times. Talk to the main agent in its chat." : "Not asked again unless what's finished changes, or you ask."}</Text>
    <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 8 }}>
      {!missed?.exhausted && <Button theme={theme} compact={compact} icon="Send" title={missed ? "Ask again" : "Ask to finish"} accessibilityLabel={missed ? `Ask again: ${FINISH_ASK}` : `Ask to finish: ${FINISH_ASK}`} accessibilityHint={blocker ?? undefined} loading={ask.isPending} disabled={ask.isPending || !!blocker} onPress={() => ask.mutate(check.batchId)} />}
      {!!missed && openAgent && <Button theme={theme} compact={compact} kind="ghost" icon="MessageSquare" title="Open agent" accessibilityLabel="Open main agent" onPress={() => openAgent(w.mainAgentId)} />}
      {!!blocker && !missed?.exhausted && <Text style={[t.small, { flexShrink: 1 }]}>{blocker}</Text>}
    </View>
  </View>;
}
