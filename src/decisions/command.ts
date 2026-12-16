import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { MeshIdentity, MeshStore } from "../mesh/store.js";
import { renderDecision, terminalOperator, watchDecision } from "./render.js";
import { humanQuestion } from "./presentation.js";
import type { FabricQuestionRenderers } from "../fabric-state.js";
import type { FabricQuestionPresentV1 } from "../protocol.js";
import { decisionHopLabel, DecisionStore, type DecisionRecord } from "./store.js";

// `/fabric decisions [id]`: list open decisions and answer one through native
// dialogs, or through a registered question renderer when `ui.questionRenderers`
// is on. The person at the terminal may answer any holder.

const CANCEL_LABEL = "Cancel this decision";
const ANSWER_LABEL = "Answer this question";

export const humanDecisionIdentity = (): MeshIdentity => {
  const user = terminalOperator();
  return { id: `user:${user}`, name: user, kind: "main" };
};

const summary = (record: DecisionRecord): string => {
  const hop = decisionHopLabel(record);
  const chain = hop ? ` (${hop}: ${record.escalation!.chain.join(" > ")})` : "";
  return `${record.title} · ${record.kind} · ${record.holder}${chain} · ${record.id.slice(-6)}`;
};

const notifySettled = (context: ExtensionContext, record: DecisionRecord): void => {
  if (record.status === "answered") {
    const option = record.options?.find((candidate) => candidate.id === record.answer?.optionId);
    context.ui.notify(option ? `Answered ${record.id}: ${option.label}` : `Answered ${record.id}`, "info");
  } else if (record.status === "cancelled") {
    context.ui.notify(`Cancelled decision ${record.id}`, "info");
  } else {
    context.ui.notify(`Decision ${record.id} is ${record.status}`, "info");
  }
};

export const openFabricDecisions = async (
  mesh: MeshStore,
  context: ExtensionContext,
  requestedId?: string,
  renderers?: FabricQuestionRenderers,
  /** Client-terminal presentation for renderers when `context.ui` has no terminal (daemon `ctx.mode` "rpc"). */
  present?: FabricQuestionPresentV1,
  automatic?: { holder: string; signal: AbortSignal },
): Promise<void> => {
  const store = new DecisionStore(mesh, humanDecisionIdentity());
  if (automatic) {
    if (!requestedId || !context.hasUI || automatic.signal.aborted || !renderers) return;
    const record = await store.get(requestedId);
    if (!record || !humanQuestion(record) || record.holder !== automatic.holder || automatic.signal.aborted) return;
    await promptDecision(store, context, record, renderers, present, automatic.signal);
    return;
  }
  const open = await store.list({ status: "open", limit: 200 });
  if (!context.hasUI) {
    context.ui.notify(open.length ? open.map(summary).join("\n") : "No open Fabric decisions", "info");
    return;
  }
  let record = requestedId
    ? open.find((candidate) => candidate.id === requestedId || candidate.id.endsWith(requestedId))
    : undefined;
  if (!record) {
    if (open.length === 0) {
      context.ui.notify(requestedId ? `No open decision matches ${requestedId}` : "No open Fabric decisions", "info");
      return;
    }
    const labels = open.map((candidate, index) => `${index + 1}. ${summary(candidate)}`);
    const picked = await context.ui.select("Fabric decisions", labels);
    if (picked === undefined) return;
    record = open[labels.indexOf(picked)];
    if (!record) return;
  }
  const current = await store.get(record.id);
  if (current?.status !== "open" || current.holder !== record.holder) return;
  await promptDecision(store, context, current, renderers, present);
};

const promptDecision = async (
  store: DecisionStore,
  context: ExtensionContext,
  record: DecisionRecord,
  renderers?: FabricQuestionRenderers,
  present?: FabricQuestionPresentV1,
  automatic?: AbortSignal,
): Promise<void> => {
  const prompt = [record.title, record.body].filter(Boolean).join("\n\n");
  const by = { answeredBy: terminalOperator(), via: "tui" };
  const watch = watchDecision(store, record.id, automatic, record.holder);
  const authorize = (current: DecisionRecord) => {
    watch.signal.throwIfAborted();
    if (current.holder !== record.holder) throw new Error("Decision holder changed");
  };
  try {
    if (renderers) {
        const rendered = await renderDecision({
          renderers,
          surface: automatic && record.holder === "root" ? "child-question" : "decisions-command",
          ui: context.ui,
          ...(present ? { present } : {}),
          store,
          record,
          watch,
          by,
        });
        if (rendered.kind === "settled") {
          notifySettled(context, rendered.record);
          return;
        }
        // Dismissed leaves the decision open; fallback shows Fabric's own dialog.
        if (automatic || rendered.kind !== "fallback") return;
    }
    if (record.options) {
      const labels = [...record.options.map((option) => option.label), CANCEL_LABEL];
      const picked = await context.ui.select(prompt, labels, { signal: watch.signal });
      if (picked === undefined) return;
      if (picked === CANCEL_LABEL) {
        await store.cancel(record.id, by, authorize);
        context.ui.notify(`Cancelled decision ${record.id}`, "info");
        return;
      }
      const option = record.options[labels.indexOf(picked)];
      if (!option) return;
      await store.answer(record.id, { optionId: option.id }, by, authorize);
      context.ui.notify(`Answered ${record.id}: ${option.label}`, "info");
      return;
    }
    // A text box cannot tell an empty answer from a cancel, so ask which one first.
    const action = await context.ui.select(prompt, [ANSWER_LABEL, CANCEL_LABEL], { signal: watch.signal });
    if (action === undefined) return;
    if (action === CANCEL_LABEL) {
      await store.cancel(record.id, by, authorize);
      context.ui.notify(`Cancelled decision ${record.id}`, "info");
      return;
    }
    const text = record.input === "editor"
      ? await context.ui.editor(prompt)
      : await context.ui.input(prompt, undefined, { signal: watch.signal });
    if (text === undefined) return;
    await store.answer(record.id, { text }, by, authorize);
    context.ui.notify(`Answered ${record.id}`, "info");
  } catch (error) {
    context.ui.notify(error instanceof Error ? error.message : String(error), "error");
  } finally {
    watch.stop();
  }
};
