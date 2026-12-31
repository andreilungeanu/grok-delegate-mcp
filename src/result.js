import { normalizeAgentReportedFiles } from "./agent-reported-files.js";
import { PLAN_PRIORITIES, PLAN_STATUSES } from "./acp-enums.js";
import { DEFAULT_MODEL } from "./model-options.js";

export function fmtDuration(ms) {
  const s = Math.round(ms / 1000);
  return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m${String(s % 60).padStart(2, "0")}s`;
}

const USAGE_FIELDS = ["inputTokens", "outputTokens", "totalTokens", "cachedReadTokens", "cacheCreationTokens", "reasoningTokens"];

// The turn's token counts from the prompt reply's _meta.usage; undefined when none is a number.
function usageFrom(res) {
  const usage = res?._meta?.usage;
  const counts = USAGE_FIELDS.filter((k) => Number.isFinite(usage?.[k])).map((k) => [k, usage[k]]);
  return counts.length ? Object.fromEntries(counts) : undefined;
}

// ACP bounds priority and status. An entry without text is dropped and a value outside the
// bounds removed, so the result keeps its shape.
export function sanitizeTodos(state) {
  const todos = state.planEntries.filter((raw) => typeof raw?.content === "string").map((raw) => ({
    content: raw.content,
    ...(PLAN_PRIORITIES.includes(raw.priority) ? { priority: raw.priority } : {}),
    ...(PLAN_STATUSES.includes(raw.status) ? { status: raw.status } : {}),
  }));
  const count = (status) => todos.filter((t) => t.status === status).length;
  return {
    todos,
    todoProgress: { total: todos.length, completed: count("completed"), inProgress: count("in_progress"), pending: count("pending") },
  };
}

/**
 * @param {any} res the prompt reply that ended the turn
 * @param {ReturnType<typeof import("./turn-state.js").makeTurnState>} state
 * @param {{
 *   sessionId: string, resumed: boolean, workspace: string, mode: string, model?: string,
 *   chosenModel: string, effectiveEffort?: Record<string, string>, resumeNote?: string,
 *   approvals: import("./acp-client.js").Approvals, asksUser: boolean, warnings: string[],
 * }} opts
 */
export function buildResult(res, state, {
  sessionId, resumed, workspace, mode, model, chosenModel, effectiveEffort, resumeNote,
  approvals, asksUser, warnings,
}) {
  // A turn that ended on the agent's question hands back what it said before asking, if anything.
  const asked = state.questions.length > 0;
  // A handed-over plan leads; what the agent said after handing it over follows.
  let result = [state.planHandoff, asked ? state.questionLeadIn : state.text()].filter(Boolean).join("\n\n");
  const finalMessageAvailable = result.length > 0;
  let resultSource = finalMessageAvailable
    ? (state.sawToolCall ? "post-tool" : "tool-free-stream")
    : "none";
  const protocolWarnings = [];
  if (!finalMessageAvailable && !asked && state.discardedResult) {
    result = state.discardedResult;
    resultSource = "pre-tool-fallback";
    protocolWarnings.push(
      "the agent ran a tool after its last message and never spoke again, so no final message closed the turn."
      + " result carries the last message before that tool call — it may be a preamble rather than the answer."
    );
  } else if (!finalMessageAvailable && !asked) {
    protocolWarnings.push("the agent ended the turn without emitting any message; result is empty.");
  }
  let stopReason;
  if (res?.stopReason !== undefined) {
    if (typeof res.stopReason !== "string") {
      protocolWarnings.push("stopReason dropped: ACP requires a string stop reason");
    } else if (res.stopReason !== "end_turn") {
      // end_turn is the normal case; only a refusal, a cancel or an output cap is surfaced.
      stopReason = res.stopReason;
    }
  }
  // The turn ended on a refused permission request (measured). In auto mode the bridge refuses,
  // or the host's user when every request goes to one.
  if (approvals === "auto" && res?._meta?.cancellationCategory === "PermissionRejected") {
    const who = asksUser ? "the host's user did not allow it" : "the bridge refused it";
    protocolWarnings.push(`Grok Build's auto mode asked to approve ${state.lastToolLabel || "a tool call"}; ${who}.`);
  }
  /** @type {any} */
  const out = {
    result,
    sessionId,
  };
  // Absent means nothing reported, not nothing changed: shell edits leave no diff event.
  const filesReported = normalizeAgentReportedFiles(state.touchedPaths(), workspace);
  if (filesReported.length) out.filesReportedByEditTools = filesReported;
  // resultSource appears only when it warns; resumed only when a resume took (a failed one has
  // its own warning).
  if (resultSource !== "post-tool" && resultSource !== "tool-free-stream" && !asked) out.resultSource = resultSource;
  if (resumed) out.resumed = true;
  // Only when another model ran than the one asked for, or than the default when none was: the
  // prompt reply names it, else the one selected.
  const reported = res?._meta?.modelId;
  const servedModel = typeof reported === "string" && reported ? reported : chosenModel;
  if (servedModel !== (model ?? DEFAULT_MODEL)) out.effectiveModel = servedModel;
  // Unlike effectiveModel, present whenever known: an omitted effort runs at whatever the agent
  // has saved for the model, and this is the only place the caller can see what that was.
  if (effectiveEffort !== undefined) out.effectiveEffort = effectiveEffort;
  if (stopReason !== undefined) out.stopReason = stopReason;
  const usage = usageFrom(res);
  if (usage) out.usage = usage;
  if (state.questions.length) out.questions = [...state.questions];
  if (resumeNote) protocolWarnings.push(resumeNote);
  // Stopping the agent at the end of the turn stops the background work it started (measured).
  const running = [...state.backgroundTasks.values()];
  if (running.length) {
    protocolWarnings.push(`${running.length} background task${running.length === 1 ? " was" : "s were"} still running when the turn ended and stopped with the agent: ${running.join("; ")}`);
  }
  protocolWarnings.push(...warnings);
  // Only when the agent tracked todos: an empty list would read as "nothing done". The list
  // itself only while items remain; once all are done it restates the counts. Agent mode only:
  // a host resumes on unfinished todos, and plan and ask leave every step of a plan unfinished.
  const { todos, todoProgress } = sanitizeTodos(state);
  if (mode === "agent" && todoProgress.total > 0) {
    out.todoProgress = todoProgress;
    if (todoProgress.completed < todoProgress.total) out.todos = todos;
  }
  if (protocolWarnings.length) out.protocolWarnings = protocolWarnings;
  return out;
}
