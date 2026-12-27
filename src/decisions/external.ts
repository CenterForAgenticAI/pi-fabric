import type { AgentHandleInfo, AgentRunRecord } from "../agents/types.js";
import type { FabricQuestionDecisionV1, FabricQuestionExternalRecordV1 } from "../protocol.js";
import { MAX_DECISION_TITLE_CHARS } from "./store.js";

// A child ask backed by an outside record (for example `pi-decision`) has no
// Fabric decision: the outside system owns it. This module gives such an ask the
// shape of a question decision for renderers and for `decisions.list`
// `includeExternal`, and never writes to the decision store.

const clip = (value: string, max: number): string =>
  value.length <= max ? value : `${value.slice(0, max - 1)}…`;

/** What `decisions.list` returns for an open external-record question. */
export type ExternalQuestionDecision = FabricQuestionDecisionV1 & {
  status: "open";
  onExpire: "cancel";
  /** Marks a record that is not in the decision store. */
  external: true;
  externalRecord: FabricQuestionExternalRecordV1;
};

export const externalQuestionLabel = (name: string, title: string | undefined): string =>
  clip(`${name}: ${title || "question"}`, MAX_DECISION_TITLE_CHARS);

/** The question-decision shape of an external-record ask; held by root, never stored. */
export const externalQuestionRecord = (input: {
  label: string;
  externalRecord: FabricQuestionExternalRecordV1;
  raisedBy: FabricQuestionDecisionV1["raisedBy"];
  createdAt: number;
  deadline?: number;
}): FabricQuestionDecisionV1 => ({
  id: `ext:${input.externalRecord.system}:${input.externalRecord.id}`,
  kind: "question",
  title: clip(input.label, MAX_DECISION_TITLE_CHARS),
  input: "text",
  holder: "root",
  raisedBy: input.raisedBy,
  createdAt: input.createdAt,
  ...(input.deadline !== undefined ? { deadline: input.deadline } : {}),
  externalRecord: input.externalRecord,
});

/**
 * The open external-record questions of these runs, newest first: the
 * `blockedOn.externalQuestion` each run record carries while its child waits.
 * One record per outside record id, even when several runs name it.
 */
export const externalQuestionDecisions = (
  runs: ReadonlyArray<AgentRunRecord | AgentHandleInfo>,
): ExternalQuestionDecision[] => {
  const records = new Map<string, ExternalQuestionDecision>();
  for (const run of runs) {
    const question = "blockedOn" in run ? run.blockedOn?.externalQuestion : undefined;
    if (!question) continue;
    const record = externalQuestionRecord({
      label: externalQuestionLabel(run.actorName ?? run.name, question.title),
      externalRecord: { system: question.externalRecord.system, id: question.externalRecord.id },
      raisedBy: {
        participantId: run.actorId ?? run.id,
        runId: run.id,
        ...(run.runnerSessionId ? { sessionId: run.runnerSessionId } : {}),
      },
      createdAt: question.openedAt,
      ...(question.deadline !== undefined ? { deadline: question.deadline } : {}),
    });
    records.set(record.id, {
      ...record,
      externalRecord: record.externalRecord!,
      status: "open",
      onExpire: "cancel",
      external: true,
    });
  }
  return [...records.values()].sort((left, right) => right.createdAt - left.createdAt || left.id.localeCompare(right.id));
};
