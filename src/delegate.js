import process from "node:process";
import { statSync } from "node:fs";
import { AcpClient } from "./acp-client.js";
import { DEFAULT_HARD_CAP_MS, SessionSupervisor } from "./session-supervisor.js";
import { normalizeAgentReportedFiles } from "./agent-reported-files.js";
import { makeTurnState } from "./turn-state.js";
import { buildContextBlocks } from "./context-blocks.js";
import { configureSession, openSession } from "./open-session.js";
import { buildResult, fmtDuration, sanitizeTodos } from "./result.js";
import { makeError, rpcNote } from "./errors.js";
import { transcriptFrames } from "./jsonrpc.js";

const DEFAULT_HANDSHAKE_MS = 60000;
const DEFAULT_HEARTBEAT_MS = 30000;

// A malformed or non-positive value falls back to the default, so a blank var (Number("") is 0)
// cannot arm a zero-length deadline.
function envMs(name, fallback) {
  const raw = process.env[name];
  if (raw === undefined) return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

// A blank spec costs a billed turn that only replies "No prompt content provided".
function assertSpec(spec) {
  if (typeof spec === "string" && spec.trim() === "") {
    throw makeError("invalid-spec", "spec is empty. Provide a task brief.");
  }
}

// Required, never defaulted: under npx or a plugin launch the server's cwd is a cache directory or
// the user's home, where an auto-approved agent would then work. Must exist, or the agent's first
// write turns a typo into a new empty tree.
function assertWorkspace(workspace) {
  if (typeof workspace !== "string" || workspace.trim() === "") {
    throw makeError("invalid-workspace", "workspace is required. Name the directory the agent should work in.");
  }
  let stat;
  try {
    stat = statSync(workspace);
  } catch {
    throw makeError("invalid-workspace", `workspace ${workspace} does not exist. Create it first, or point at an existing directory.`);
  }
  if (!stat.isDirectory()) {
    throw makeError("invalid-workspace", `workspace ${workspace} is not a directory.`);
  }
}

/**
 * @param {{
 *   spec?: string, mode?: string, approvals?: import("./request-router.js").Approvals,
 *   askPermission?: import("./request-router.js").AskPermission,
 *   resumeSessionId?: string, workspace?: string,
 *   model?: string, effort?: string, fast?: boolean, context?: string,
 *   contextFiles?: string[], clientFactory?: (opts: any) => any,
 *   handshakeMs?: number, hardCapMs?: number,
 *   onSessionReady?: (sessionId: string, client: any) => void,
 *   onPromptSent?: (sessionId: string, resumeNote?: string) => void,
 *   onTurnEnd?: () => void,
 *   onProgress?: (message: string) => void,
 *   progressThrottleMs?: number, heartbeatMs?: number, signal?: AbortSignal,
 * }} [opts]
 */
export async function runDelegate({
  spec, mode = "agent", approvals = "auto", askPermission, resumeSessionId, workspace,
  model, effort, fast = false, context, contextFiles, clientFactory,
  handshakeMs, hardCapMs,
  onSessionReady, onPromptSent, onTurnEnd, onProgress, progressThrottleMs = 2000,
  heartbeatMs = DEFAULT_HEARTBEAT_MS,
  signal,
} = {}) {
  // No await before the abort listener below: addEventListener does not replay an abort that
  // already fired. Throw, not supervisor.abort(): tripping before supervise() installs its reject
  // settles the supervisor with nothing listening.
  if (signal?.aborted) {
    throw makeError("aborted", "delegation aborted by MCP host.");
  }
  // Before the spawn: validating later costs a process, a handshake and a billed turn.
  assertWorkspace(workspace);
  assertSpec(spec);
  const promptText = spec;
  const capMs = hardCapMs ?? envMs("GROK_DELEGATE_HARD_CAP_MS", DEFAULT_HARD_CAP_MS);
  const shakeMs = handshakeMs ?? envMs("GROK_DELEGATE_HANDSHAKE_MS", DEFAULT_HANDSHAKE_MS);
  const state = makeTurnState({ onProgress, progressThrottleMs });

  const make = clientFactory || ((opts) => new AcpClient(opts));
  const client = make({
    cwd: workspace,
    approvals,
    askPermission,
    onAnswer: state.recordAnswer,
    onPlanHandoff: state.recordPlanHandoff,
    onQuestions: state.recordQuestions,
    // A subagent's write tool runs even in plan mode (measured); without subagents there is none.
    agentEnv: { GROK_SUBAGENTS: "0" },
  });
  const supervisor = new SessionSupervisor(client, { handshakeMs: shakeMs, hardCapMs: capMs });
  const onAbort = () => supervisor.abort();
  signal?.addEventListener("abort", onAbort, { once: true });

  // The bridge cannot see inside a running shell command, so a long silence is reported
  // rather than acted on: the caller gets elapsed time and frame age and can decide.
  let promptInFlight = false;
  let heartbeat = null;
  const startHeartbeat = () => {
    // Setup orphaned by a trip must not arm a timer the teardown has already cleared.
    if (!(heartbeatMs > 0) || supervisor.settled) return;
    const startedAt = Date.now();
    heartbeat = setInterval(() => {
      const parts = [
        `still working — ${fmtDuration(Date.now() - startedAt)} elapsed`,
        `last agent frame ${fmtDuration(supervisor.msSinceActivity())} ago`,
      ];
      const todo = state.todoLabel();
      if (todo) parts.push(todo);
      if (state.lastToolLabel) parts.push(`running: ${state.lastToolLabel}`);
      try { onProgress?.(parts.join(", ").slice(0, 200)); } catch {}
    }, heartbeatMs);
    heartbeat.unref?.();
  };

  // Malformed frames seen mid-turn; merged into protocolWarnings at the end.
  const frameWarnings = [];

  // One line of at most 200 characters for progress and a stall error's "last tool call": a
  // command's title is the command verbatim, a whole script included.
  const labelTool = (started) => {
    const { title, path } = state.lastTool;
    const label = (String(title) + (path && !String(title).includes(path) ? " — " + path : "")).replace(/\s+/g, " ").trim().slice(0, 200);
    if (!started && label === state.lastToolLabel) return;
    state.lastToolLabel = label;
    try { onProgress?.(("running: " + label).slice(0, 200)); } catch {}
  };

  // session/load replays the previous turn as ordinary updates. state.reset() clears what they
  // set; only this guard keeps them out of progress.
  client.on("background-task", (update) => { if (promptInFlight) state.recordBackgroundTask(update); });
  const recordEdits = (up) => {
    // Array.isArray, not `|| []`: iterating a non-array throws in the readline callback, an
    // uncaught exception that takes down the whole server.
    for (const c of Array.isArray(up.content) ? up.content : []) {
      if (!c || typeof c !== "object" || Array.isArray(c) || typeof c.type !== "string"
        || (c.type === "diff" && (typeof c.path !== "string" || !c.path))) {
        const warning = "malformed tool content dropped: expected content blocks with string diff paths";
        if (!frameWarnings.includes(warning)) frameWarnings.push(warning);
        continue;
      }
      if (c.type === "diff") {
        state.recordEdit(up.toolCallId, c.path);
        try { onProgress?.("editing " + c.path); } catch {}
      }
    }
    // Grok Build sends a refused write's diff, then its failed status in a later update (measured).
    if (up.status === "failed") state.edits.delete(up.toolCallId);
  };
  client.on("update", (u) => {
    if (!promptInFlight) return;
    const up = u?.update || {};
    // A subagent's session reports on this connection under its own id (measured).
    if (typeof u?.sessionId === "string" && u.sessionId !== sessionId) return;
    if (up.sessionUpdate === "plan") {
      // A non-array would reach the sanitizer's forEach and throw after the work is done.
      if (up.entries !== undefined && !Array.isArray(up.entries)) {
        frameWarnings.push(
          `plan entries dropped: ACP requires an array, got ${up.entries === null ? "null" : typeof up.entries}`
        );
        state.recordPlan([]);
      } else if (mode === "agent") {
        // In plan and ask the entries are the steps of a plan, not work in progress.
        state.recordPlan(up.entries || []);
      }
    }
    // The agent's turn title ("File Creator"): a live label and timeout forensics. Kept out of the
    // result, where it has contradicted the answer ("No Image Detected" on an image turn).
    if (up.sessionUpdate === "session_info_update" && typeof up.title === "string" && up.title) {
      if (up.title !== state.sessionTitle) { try { onProgress?.(`turn titled: ${up.title}`.slice(0, 200)); } catch {} }
      state.sessionTitle = up.title;
    }
    if (up.sessionUpdate === "agent_thought_chunk" && up.content?.text) {
      state.thoughts.push(up.content.text);
    }
    if (up.sessionUpdate === "tool_call") {
      state.startTool(up.toolCallId, up.status);
      state.lastTool = { id: up.toolCallId, title: up.title || up.kind || "tool", path: up.locations?.[0]?.path };
      labelTool(true);
    }
    if (up.sessionUpdate === "agent_message_chunk" && up.content?.text) {
      const text = up.content.text;
      if (state.collectingResult()) state.appendResult(text);
      state.messages.push(text);
    }
    if (up.sessionUpdate === "tool_call_update") {
      state.updateToolStatus(up.toolCallId, up.status);
      // tool_call names only the kind ("Terminal", "Edit File"); the command or path comes on a
      // later update for the same id. Only the newest call is relabelled.
      const tool = state.lastTool;
      if (tool && up.toolCallId != null && up.toolCallId === tool.id) {
        const path = up.locations?.[0]?.path;
        if (typeof up.title === "string" && up.title.trim()) tool.title = up.title;
        if (typeof path === "string" && path) tool.path = path;
        labelTool(false);
      }
      recordEdits(up);
    }
  });

  let sessionId;
  let resumeMissed;
  // Otherwise a resume hint reads as continuing work this session never had.
  const resumeNote = () => (resumeMissed
    ? `the agent has no session ${resumeSessionId}, so a fresh session was opened without that earlier work.`
    : undefined);
  /** @type {Awaited<ReturnType<typeof configureSession>>} */
  let configured;
  const contextWarnings = [];
  // Set before the teardown in finally, which notes an unconfirmed stop on whichever is going out.
  /** @type {any} */
  let out;
  /** @type {{ cause: any, reason?: string, notes: string[] } | undefined} */
  let failure;
  try {
    const res = await supervisor.supervise(async () => {
      await client.start();
      await client.initialize();
      const sess = await openSession(client, resumeSessionId, workspace);
      sessionId = sess.sessionId;
      resumeMissed = sess.resumeMissed === true;
      supervisor.setSessionId(sessionId);
      onSessionReady?.(sessionId, client);
      configured = await configureSession(client, { sessionId, resumed: !!resumeSessionId && !resumeMissed, model, effort, fast, context, mode });
      // Everything a session/load replay may have written belongs to the previous turn.
      state.reset();
      supervisor.promptStarted();
      startHeartbeat();
      try {
        const blocks = await buildContextBlocks(contextFiles, workspace, client, contextWarnings);
        // Raised with the prompt, so a frame sent while attachments were read is not folded in.
        promptInFlight = true;
        const turn = client.prompt(sessionId, [{ type: "text", text: promptText }, ...blocks]);
        // Every argument has been accepted by now, so a caller may stop waiting on the result.
        try { onPromptSent?.(sessionId, resumeNote()); } catch {}
        return await turn;
      } finally {
        // The result is assembled across later awaits; a frame trailing the turn must not join it.
        promptInFlight = false;
        // A background subagent's approval can outlast the turn (measured); closed before the result
        // is built, it is named there as not approved.
        client.endTurn?.();
      }
    });
    state.thoughts.end();
    state.messages.end();
    out = buildResult(res, state, {
      sessionId, resumed: !!resumeSessionId && sessionId === resumeSessionId, workspace, mode, model,
      chosenModel: configured.chosenModel, effectiveEffort: configured.effectiveEffort, resumeNote: resumeNote(),
      warnings: [...configured.warnings, ...contextWarnings, ...frameWarnings],
    });
    return out;
  } catch (err) {
    // A cancel before the prompt is the outcome the caller asked for: there was no turn to fail.
    if (err?.reason === "cancelled-in-setup" && sessionId) {
      out = { result: "", sessionId, resultSource: "none", stopReason: "cancelled" };
      if (resumeSessionId && sessionId === resumeSessionId) out.resumed = true;
      if (resumeMissed) out.protocolWarnings = [resumeNote()];
      return out;
    }
    // A JSON-RPC code means the agent answered with an error, not that the bridge broke: a rejected
    // argument (-32602) or a failure of its own (-32603).
    const fromAgent = !err?.reason && typeof err?.code === "number";
    const reason = err?.reason || (fromAgent ? "agent-error" : undefined);
    failure = { cause: err, reason, notes: [] };
    const { notes } = failure;
    if (fromAgent) notes.push(rpcNote(err));
    // A bare duration cannot distinguish a wedged agent from a slow command, so name what was
    // outstanding — it also lets a retry resume the work already done.
    const isTimeout = reason === "hard-cap";
    // A handshake timeout gets the forensics but not the long-command advice: no prompt was sent,
    // so no shell command explains the silence.
    const isStall = isTimeout || reason === "handshake-timeout";
    // Not on an abort: a cancelled request gets no response, and a cancelled task keeps its own
    // status message.
    if (isStall || reason === "agent-exit") {
      const age = fmtDuration(supervisor.msSinceActivity());
      notes.push(`\n\nLast ACP frame ${age} ago${state.lastToolLabel ? `; last tool call: ${state.lastToolLabel}` : ""}.`);
      if (state.sessionTitle) notes.push(` The agent titled this turn ${JSON.stringify(state.sessionTitle)}.`);
      const { todoProgress } = sanitizeTodos(state);
      if (mode === "agent" && todoProgress.total > 0) {
        const current = state.todoLabel();
        notes.push(` ${todoProgress.completed} of ${todoProgress.total} todos completed${current ? `; ${current}` : ""}.`);
      }
      const files = normalizeAgentReportedFiles(state.touchedPaths(), workspace);
      if (files.length) notes.push(` Files reported edited: ${files.join(", ")}.`);
    }
    if (resumeMissed) notes.push(` Note: ${resumeNote()}`);
    // Any failure after session/new leaves a resumable session, unknown-model and a rejected
    // config value included, not just the stalls.
    if (sessionId) notes.push(` Resume with resumeSessionId ${sessionId}.`);
    if (isTimeout) {
      notes.push(" A long-running command can emit nothing over ACP until it exits."
        + " Split the command or raise GROK_DELEGATE_HARD_CAP_MS; a command left in the background stops when the turn ends.");
    }
    // Opt-in: raw frames add nothing actionable to the caller's context beyond the forensics
    // above; they help only someone debugging the bridge.
    const frames = transcriptFrames();
    if (frames > 0) {
      try {
        const transcript = client.getTranscript?.(frames);
        if (transcript) notes.push(`\n\n--- recent ACP transcript (last ${frames} frames) ---\n` + transcript);
      } catch {}
    }
  } finally {
    // The turn is decided: from here a cancel finds nothing running.
    try { onTurnEnd?.(); } catch {}
    clearInterval(heartbeat);
    signal?.removeEventListener("abort", onAbort);
    try { supervisor.finish(); } catch {}
    // Awaited: a host may close stdin on the result, and on Windows the server's exit does not take
    // a running agent with it (server.smoke.test.js). A stop that cannot confirm the exit is noted.
    const exited = await client.stop();
    if (exited === false) {
      const pid = client.child?.pid;
      const note = `the bridge stopped the agent${pid ? ` (pid ${pid})` : ""} but could not confirm that it and its processes exited; they may still be running.`;
      if (failure) failure.notes.push(` Note: ${note}`);
      else if (out) (out.protocolWarnings ??= []).push(note);
    }
  }
  // After teardown, so the exit note it adds is in the message.
  const { cause, reason, notes } = /** @type {NonNullable<typeof failure>} */ (failure);
  throw makeError(reason, (cause?.message || String(cause)) + notes.join(""), { code: cause?.code, cause });
}
