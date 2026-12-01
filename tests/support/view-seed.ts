// A busy fictional workspace for the view's cost (tests/view-cost.test.ts): three stacks of PRs, open and answered
// questions, tasks and repair batches, the shape a long-running workspace reaches. Every name is invented.
import { workspace, pr, snapshot, clock } from "../fixtures";
import { obligationSchema, type Workspace } from "../../shared/model";
import { questionSchema } from "../../shared/questions";

const at = (minutes: number) => new Date(clock - minutes * 60_000).toISOString();
const ask = (n: number, answered: boolean) => questionSchema.parse({ id: `Q${n}`, title: `Pick a rollout window for step ${n}`, question: `Which window should migration step ${n} run in? The backfill touches \`payment_attempts\` and takes about 40 minutes.`,
  options: [{ letter: "A", label: "Tonight", consequence: "Low traffic; the on-call is around." }, { letter: "B", label: "Tomorrow morning", consequence: "The team is in, traffic is higher." }, { letter: "C", label: "After the freeze", consequence: "Safest; slips the date by a week." }],
  recommend: "A", askedBy: "main-agent", askedAt: at(600 - n), mode: answered ? "keep-building" : "stop",
  ...(answered ? { answer: { choice: "A", at: at(500 - n), by: "developer", delivery: { state: "sent", to: "main-agent", messageId: `m${n}`, at: at(499 - n) } } } : {}) });

export function busyWorkspace(): Workspace {
  const stacks = ["Checkout retries", "Retry dashboards", "Webhook v2"];
  const prs = Array.from({ length: 36 }, (_, i) => {
    const stack = stacks[i % 3]!; const n = 2100 + i;
    return pr({ key: `acme/storefront#${n}`, repo: "acme/storefront", number: n, stack, parent: i >= 3 ? `acme/storefront#${n - 3}` : null,
      snapshot: snapshot({ title: `${stack}: step ${Math.floor(i / 3) + 1}`, url: `https://github.com/acme/storefront/pull/${n}`, state: i < 12 ? "MERGED" : "OPEN", reviewDecision: i % 5 === 0 ? "APPROVED" : "", failedChecks: i % 7 === 0 ? [{ name: "unit", url: null }] as never : [] }) });
  });
  const questions = [...Array.from({ length: 40 }, (_, i) => ask(i + 1, true)), ask(41, false), ask(42, false)];
  const obligations = Array.from({ length: 16 }, (_, i) => obligationSchema.parse({ id: `t${i}`, title: `Backfill account group ${i + 1} after its step deploys`, status: i < 6 ? "done" : "waiting", afterPrs: [], evidence: i < 6 ? "Ran it on staging." : "", enable_follow_up: true, revision: 0 }));
  return workspace({ title: "Retry failed card payments at checkout", prs, questions, obligations });
}

/** The same workspace a moment later with one more open question (a new ask arriving). */
export function withNewQuestion(w: Workspace): Workspace {
  return { ...w, questions: [...w.questions, ask(43, false)], updatedAt: new Date(clock + 60_000).toISOString() };
}
