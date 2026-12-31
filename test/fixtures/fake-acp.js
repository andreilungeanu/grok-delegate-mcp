// A fake ACP server: reads newline JSON-RPC on stdin, replies on stdout. Prompt streams a
// diff-edit pair + message + end_turn; plan mode sends two plan updates, then _x.ai/exit_plan_mode.
// In auto mode a prompt naming a .claude/ file asks to approve the write first, as grok 2.0.31 does.
// Refused with a followup_message it carries on without the write; without one it ends the turn.
import readline from "node:readline";

const EXIT_PLAN_REQ_ID = 9001;
const PERMISSION_REQ_ID = 9002;
let currentMode = "agent";
let currentModel = "composer-2.5";
let pendingPrompt = null;
let autoMode = false;

const out = (o) => process.stdout.write(JSON.stringify(o) + "\n");

function askPermission(m) {
  const sid = m.params?.sessionId || "sess-1";
  pendingPrompt = m;
  out({ jsonrpc: "2.0", id: PERMISSION_REQ_ID, method: "session/request_permission", params: {
    sessionId: sid,
    toolCall: { toolCallId: "tool_fake-1", kind: "edit", title: "Write `.claude/settings.local.json`", rawInput: { variant: "Write", file_path: ".claude/settings.local.json", content: "{}" } },
    options: [{ optionId: "allow-once", name: "Yes", kind: "allow_once" }, { optionId: "reject-once", name: "No", kind: "reject_once" }],
  } });
}

function finishWithoutWrite(m) {
  out({ jsonrpc: "2.0", method: "session/update", params: { sessionId: m.params?.sessionId || "sess-1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Left out." } } } });
  out({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn" } });
}

function finishRejectedPrompt(m) {
  const sid = m.params?.sessionId || "sess-1";
  out({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: {
    sessionUpdate: "tool_call", toolCallId: "tool_fake-1", title: "Write `.claude/settings.local.json`", kind: "edit", status: "failed",
  } } });
  out({ jsonrpc: "2.0", id: m.id, result: { stopReason: "cancelled", _meta: { cancellationCategory: "PermissionRejected" } } });
}

function finishAgentPrompt(m) {
  const sid = m.params?.sessionId || "sess-1";
  out({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: {
    sessionUpdate: "tool_call", toolCallId: "tool_fake-1", title: "Edit File", kind: "edit", status: "pending", rawInput: {},
  } } });
  out({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: {
    sessionUpdate: "tool_call_update", toolCallId: "tool_fake-1", status: "in_progress",
  } } });
  out({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: {
    sessionUpdate: "tool_call_update", toolCallId: "tool_fake-1", status: "completed",
    content: [{ type: "diff", path: "hello.txt", oldText: "-- /dev/null\n", newText: "++ b/hello.txt\ntest" }],
  } } });
  out({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "done" } } } });
  out({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn" } });
}

function startPlanPrompt(m) {
  const sid = m.params?.sessionId || "sess-1";
  pendingPrompt = m;
  out({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: {
    sessionUpdate: "plan",
    entries: [{ content: "stale step", priority: "low", status: "pending" }],
  } } });
  out({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: {
    sessionUpdate: "plan",
    entries: [{ content: "Create CHANGELOG.md", priority: "medium", status: "pending" }],
  } } });
  out({ jsonrpc: "2.0", id: EXIT_PLAN_REQ_ID, method: "_x.ai/exit_plan_mode", params: {
    sessionId: sid,
    planContent: "# Plan\n\n1. Create CHANGELOG.md",
  } });
}

function finishPlanPrompt(m) {
  const sid = m.params?.sessionId || "sess-1";
  out({ jsonrpc: "2.0", method: "session/update", params: { sessionId: sid, update: {
    sessionUpdate: "agent_message_chunk", content: { type: "text", text: "plan ready" },
  } } });
  out({ jsonrpc: "2.0", id: m.id, result: { stopReason: "end_turn" } });
}

const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const m = JSON.parse(line);
  if (m.id === EXIT_PLAN_REQ_ID && (m.result !== undefined || m.error !== undefined) && pendingPrompt) {
    const pm = pendingPrompt;
    pendingPrompt = null;
    finishPlanPrompt(pm);
    return;
  }
  if (m.id === PERMISSION_REQ_ID && pendingPrompt) {
    const pm = pendingPrompt;
    pendingPrompt = null;
    if (m.result?.outcome?.optionId === "allow-once") finishAgentPrompt(pm);
    else if (m.result?._meta?.followup_message) finishWithoutWrite(pm);
    else finishRejectedPrompt(pm);
    return;
  }
  if (m.method === "initialize") {
    const param = !!m.params?.clientCapabilities?._meta?.parameterizedModelPicker;
    return out({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true }, _meta: { parameterizedModelPicker: param } } });
  }
  if (m.method === "session/new" || m.method === "session/load") autoMode = m.params?._meta?.autoMode === true;
  if (m.method === "session/new") return out({ jsonrpc: "2.0", id: m.id, result: { sessionId: "sess-1", models: { currentModelId: "composer-2.5" }, configOptions: [
    { id: "model", currentValue: "composer-2.5", options: [{ value: "composer-2.5" }] },
  ] } });
  if (m.method === "session/load") {
    const sessionId = m.params?.sessionId;
    if (!sessionId || sessionId === "unknown") {
      return out({ jsonrpc: "2.0", id: m.id, error: { code: -32603, message: "Path not found.", data: { detail: "The system cannot find the path specified. (os error 3)", code: "FS_NOT_FOUND" } } });
    }
    return out({ jsonrpc: "2.0", id: m.id, result: {
      modes: [{ id: "agent" }, { id: "plan" }, { id: "ask" }],
      models: { currentModelId: "composer-2.5" },
      configOptions: [
        { id: "model", currentValue: "composer-2.5", options: [{ value: "composer-2.5" }] },
      ],
    } });
  }
  // Grok Build's refusal of a setting carried in a model id; this agent's models have none.
  const selecting = m.method === "session/set_model" ? m.params?.modelId : m.method === "session/set_config_option" && m.params?.configId === "model" ? m.params?.value : undefined;
  const setting = /^([^[]+)\[([^=\]]+)/.exec(selecting ?? "");
  if (setting) return out({ jsonrpc: "2.0", id: m.id, error: { code: -32602, message: "Invalid params", data: `model '${setting[1]}' has no setting '${setting[2]}'` } });
  if (selecting) currentModel = selecting;
  if (m.method === "session/set_model") {
    return out({ jsonrpc: "2.0", id: m.id, result: {} });
  }
  if (m.method === "session/set_config_option") {
    // The real agent answers a set with the current model's whole option list.
    if (m.params?.configId) return out({ jsonrpc: "2.0", id: m.id, result: { configOptions: [
      { id: "model", currentValue: currentModel, options: [{ value: currentModel }] },
    ] } });
    return out({ jsonrpc: "2.0", id: m.id, error: { code: -32603, message: "Internal error" } });
  }
  if (m.method === "session/set_mode") {
    currentMode = m.params?.modeId || "agent";
    return out({ jsonrpc: "2.0", id: m.id, result: {} });
  }
  if (m.method === "session/prompt") {
    if (!Array.isArray(m.params?.prompt)) {
      return out({ jsonrpc: "2.0", id: m.id, error: { code: -32603, message: "Internal error" } });
    }
    if (currentMode === "plan") return startPlanPrompt(m);
    if (autoMode && JSON.stringify(m.params.prompt).includes(".claude/")) return askPermission(m);
    return finishAgentPrompt(m);
  }
  if (m.method === "session/cancel") return out({ jsonrpc: "2.0", id: m.id, result: {} });
});
