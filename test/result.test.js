import { test } from "node:test";
import assert from "node:assert/strict";
import process from "node:process";
import path from "node:path";
import {
  runDelegate, stubClient, thinkingFactory, fakeFactory, replayFactory, msgChunk, toolCall,
  toolUpdate, todoFactory, TODO_LISTS,
} from "./fixtures/delegate-helpers.js";

// A stale non-terminal re-send for an already-completed tool call used to restart collection,
// demoting the collected final message to discardedResult and mislabeling it pre-tool-fallback.
function staleUpdateFactory() {
  const client = stubClient("sess-stale");
  client.prompt = async () => {
    client.emit("update", { update: { sessionUpdate: "tool_call", toolCallId: "t1", title: "Edit File", kind: "edit", status: "pending" } });
    client.emit("update", { update: { sessionUpdate: "tool_call_update", toolCallId: "t1", status: "completed" } });
    client.emit("update", { update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "final" } } });
    client.emit("update", { update: { sessionUpdate: "tool_call_update", toolCallId: "t1", status: "in_progress" } });
    return { stopReason: "end_turn" };
  };
  return client;
}

test("a stale non-terminal update for a finished tool call keeps the final message", async () => {
  const out = await runDelegate({ workspace: process.cwd(), spec: "task", clientFactory: staleUpdateFactory });
  assert.equal(out.result, "final");
  assert.equal(out.resultSource, undefined);
  assert.equal(out.protocolWarnings, undefined);
});

// The prompt reply's _meta, where Grok Build names the model that served the turn and its usage.
function promptMetaFactory(meta) {
  return () => {
    const client = stubClient("sess-model");
    client.prompt = async () => {
      client.emit("update", { update: { sessionUpdate: "agent_message_chunk", content: { text: "ok" } } });
      return { stopReason: "end_turn", ...(meta === undefined ? {} : { _meta: meta }) };
    };
    return client;
  };
}

test("runDelegate reports effectiveModel when the agent serves a different model than requested", async () => {
  const out = await runDelegate({
    spec: "task", model: "composer-2.5", workspace: process.cwd(),
    clientFactory: promptMetaFactory({ modelId: "grok-4.7" }),
  });
  assert.equal(out.effectiveModel, "grok-4.7");
});

test("runDelegate omits effectiveModel when the agent confirms the requested model", async () => {
  const out = await runDelegate({
    spec: "task", model: "composer-2.5", workspace: process.cwd(),
    clientFactory: promptMetaFactory({ modelId: "composer-2.5" }),
  });
  assert.equal(out.effectiveModel, undefined);
});

for (const [label, meta] of [["no _meta", undefined], ["no model", {}], ["a model id that is not a string", { modelId: 7 }], ["an empty model id", { modelId: "" }]]) {
  test(`runDelegate omits effectiveModel when the prompt reply carries ${label}`, async () => {
    const out = await runDelegate({ spec: "task", workspace: process.cwd(), clientFactory: promptMetaFactory(meta) });
    assert.equal(out.effectiveModel, undefined);
    assert.equal(out.usage, undefined);
  });
}

test("runDelegate reports the numeric token counts of the prompt reply and nothing else from it", async () => {
  const out = await runDelegate({
    spec: "task", workspace: process.cwd(),
    clientFactory: promptMetaFactory({ usage: { inputTokens: 120, outputTokens: "9", totalTokens: 129, modelCalls: 3, cachedReadTokens: null } }),
  });
  assert.deepEqual(out.usage, { inputTokens: 120, totalTokens: 129 });
});

test("runDelegate omits usage when the prompt reply's usage holds no number", async () => {
  const out = await runDelegate({
    spec: "task", workspace: process.cwd(),
    clientFactory: promptMetaFactory({ usage: { inputTokens: "many", modelUsage: {} } }),
  });
  assert.equal(out.usage, undefined);
});

test("runDelegate omits filesReportedByEditTools in plan mode when no diff events arrive", async () => {
  const out = await runDelegate({ spec: "draft a plan", mode: "plan", workspace: process.cwd(), clientFactory: fakeFactory });
  assert.equal(out.filesReportedByEditTools, undefined, "absence, not an empty list, means nothing was reported");
});

test("runDelegate returns the plan a plan-mode agent hands over, without its plan updates as todos", async () => {
  const out = await runDelegate({ spec: "draft a plan", mode: "plan", workspace: process.cwd(), clientFactory: fakeFactory });
  assert.equal(out.stopReason, undefined);
  assert.equal(out.result, "# Plan\n\n1. Create CHANGELOG.md\n\nplan ready");
  assert.equal(out.resultSource, undefined);
  assert.equal(out.protocolWarnings, undefined);
  assert.equal(out.todos, undefined);
  assert.equal(out.filesReportedByEditTools, undefined);
});

function planTurnFactory({ message, trailingTool = false }) {
  return () => {
    const client = stubClient("sess-plandetail");
    client.prompt = async () => {
      client.emit("update", { update: { sessionUpdate: "plan", entries: [{ content: "step", priority: "low", status: "pending" }] } });
      client.emit("update", { update: { sessionUpdate: "agent_message_chunk", content: { text: message } } });
      // A trailing tool call discards the message, so no final message closes the turn.
      if (trailingTool) {
        client.emit("update", { update: { sessionUpdate: "tool_call", toolCallId: "t1", title: "tool", status: "pending" } });
        client.emit("update", { update: { sessionUpdate: "tool_call_update", toolCallId: "t1", status: "completed" } });
      }
      return { stopReason: "end_turn" };
    };
    return client;
  };
}

// With no plan handed over, result is the agent's own message, whatever its shape.
for (const [shape, message] of [
  ["a full plan message", "Here is the plan in full. " + "Ship the change step by step with rationale. ".repeat(5)],
  ["a terse message", "plan ready"],
  ["a clarifying question", "Should the config format be TOML or JSON?"],
]) {
  test(`runDelegate returns ${shape} verbatim in plan mode`, async () => {
    const out = await runDelegate({
      spec: "plan it", mode: "plan", workspace: process.cwd(),
      clientFactory: planTurnFactory({ message }),
    });
    assert.equal(out.result, message, "result is the agent's own message");
    assert.equal(out.resultSource, undefined);
    assert.equal(out.todos, undefined);
  });
}

test("runDelegate falls back to the pre-tool preamble when a trailing tool leaves no final message", async () => {
  const out = await runDelegate({
    spec: "plan it", mode: "plan", workspace: process.cwd(),
    clientFactory: planTurnFactory({ message: "Reviewing the code.", trailingTool: true }),
  });
  assert.equal(out.result, "Reviewing the code.");
  assert.equal(out.resultSource, "pre-tool-fallback");
  assert.ok(out.protocolWarnings.some((w) => /never spoke again/.test(w)));
});

test("runDelegate does not fold reasoning (thinking) into the result", async () => {
  const progress = [];
  const out = await runDelegate({
    spec: "do the thing",
    mode: "agent",
    workspace: process.cwd(),
    clientFactory: thinkingFactory(),
    onProgress: (m) => progress.push(m),
  });
  assert.equal(out.result, "done");
  assert.ok(!out.result.includes("SECRET-THOUGHT"), "reasoning must not appear in the result");
  assert.ok(progress.some((m) => m.startsWith("thinking:")), "expected thinking progress");
  assert.ok(progress.some((m) => m.startsWith("running:")), "expected tool_call start progress");
});

async function replayResult(updates) {
  return runDelegate({
    spec: "do the thing",
    mode: "agent",
    workspace: process.cwd(),
    clientFactory: replayFactory(updates),
  });
}

test("runDelegate returns the complete stream when the turn uses no tools", async () => {
  const out = await replayResult([msgChunk("Code:\n"), msgChunk("```js\nrun();\n```")]);
  assert.equal(out.result, "Code:\n```js\nrun();\n```");
  assert.equal(out.resultSource, undefined);
});

test("runDelegate returns only text emitted after the final tool completes", async () => {
  const out = await replayResult([
    msgChunk("', '', raw, flags=re.DOTALL).strip()\n"),
    toolCall("edit-1"),
    msgChunk("text emitted while the tool is active"),
    toolUpdate("edit-1", "completed"),
    msgChunk("Updated `sbin/setup-llm` and validated it."),
  ]);
  assert.equal(out.result, "Updated `sbin/setup-llm` and validated it.");
  assert.equal(out.resultSource, undefined);
});

test("runDelegate discards text that is followed by another tool call", async () => {
  const out = await replayResult([
    msgChunk("Inspecting the implementation."),
    toolCall("read-1"),
    toolUpdate("read-1", "completed"),
    msgChunk("Found the likely issue; checking callers."),
    toolCall("search-1"),
    toolUpdate("search-1", "completed"),
    msgChunk("The callers are updated and tests pass."),
  ]);
  assert.equal(out.result, "The callers are updated and tests pass.");
  assert.equal(out.resultSource, undefined);
});

test("runDelegate waits for all active tools before collecting final text", async () => {
  const out = await replayResult([
    toolCall("read-1"),
    toolCall("read-2"),
    toolUpdate("read-1", "completed"),
    msgChunk("one tool is still active"),
    toolUpdate("read-2", "completed"),
    msgChunk("Both reads completed; here is the answer."),
  ]);
  assert.equal(out.result, "Both reads completed; here is the answer.");
  assert.equal(out.resultSource, undefined);
});

// This shape used to return "" with stopReason end_turn and no error. The discarded text is
// as often the whole answer as a preamble, so label it, warn, and return it.
test("runDelegate falls back to the last message when a tool call ends the turn", async () => {
  const out = await replayResult([
    msgChunk("I will make the edit."),
    toolCall("edit-1"),
    toolUpdate("edit-1", "completed"),
  ]);
  assert.equal(out.result, "I will make the edit.");
  assert.equal(out.resultSource, "pre-tool-fallback");
  assert.ok(out.protocolWarnings.some((w) => /never spoke again/.test(w)), "the fallback is disclosed");
});

test("runDelegate falls back to the answer, not the preamble, when both were discarded", async () => {
  const out = await replayResult([
    msgChunk("Inspecting the implementation."),
    toolCall("read-1"),
    toolUpdate("read-1", "completed"),
    msgChunk("The parser drops the trailing byte."),
    toolCall("verify-1"),
    toolUpdate("verify-1", "completed"),
  ]);
  assert.equal(out.result, "The parser drops the trailing byte.");
  assert.equal(out.resultSource, "pre-tool-fallback");
});

test("runDelegate warns rather than returning a bare empty success", async () => {
  const out = await replayResult([toolCall("edit-1"), toolUpdate("edit-1", "completed")]);
  assert.equal(out.result, "");
  assert.equal(out.resultSource, "none");
  assert.ok(out.protocolWarnings.some((w) => /without emitting any message/.test(w)));
});

test("runDelegate prefers a real final message over the fallback", async () => {
  const out = await replayResult([
    msgChunk("I will make the edit."),
    toolCall("edit-1"),
    toolUpdate("edit-1", "completed"),
    msgChunk("Edited the parser."),
  ]);
  assert.equal(out.result, "Edited the parser.");
  assert.equal(out.resultSource, undefined);
  assert.ok(!(out.protocolWarnings || []).some((w) => /never spoke again/.test(w)));
});

test("runDelegate keeps the final message when a duplicate terminal tool update arrives late", async () => {
  const out = await replayResult([
    toolCall("edit-1"),
    toolUpdate("edit-1", "completed"),
    msgChunk("Fixed the parser and added a regression test."),
    toolUpdate("edit-1", "completed"),
  ]);
  assert.equal(out.result, "Fixed the parser and added a regression test.");
  assert.equal(out.resultSource, undefined);
});

test("runDelegate preserves a legitimate code-only final response", async () => {
  const code = "```js\nexport const answer = 42;\n```";
  const out = await replayResult([
    toolCall("read-1"),
    toolUpdate("read-1", "completed"),
    msgChunk(code),
  ]);
  assert.equal(out.result, code);
  assert.equal(out.resultSource, undefined);
});

function scriptedFactory({ planEntries, stopReason = "end_turn", message = "plan ready" }) {
  return () => {
    const client = stubClient("sess-scripted");
    client.prompt = async () => {
      if (planEntries) client.emit("update", { update: { sessionUpdate: "plan", entries: planEntries } });
      client.emit("update", { update: { sessionUpdate: "agent_message_chunk", content: { text: message } } });
      return { stopReason };
    };
    return client;
  };
}

test("runDelegate drops a todo without text and the values ACP does not allow", async () => {
  const out = await runDelegate({
    spec: "plan it",
    mode: "agent",
    workspace: process.cwd(),
    clientFactory: scriptedFactory({
      planEntries: [
        { content: "valid step", priority: "high", status: "pending", id: "1" },
        { content: { text: "object content violates ACP" } },
        { content: "loose fields", priority: "urgent", status: "cancelled" },
      ],
    }),
  });
  assert.deepEqual(out.todos, [
    { content: "valid step", priority: "high", status: "pending" },
    { content: "loose fields" },
  ]);
  assert.deepEqual(out.todoProgress, { total: 2, completed: 0, inProgress: 0, pending: 1 });
  assert.equal(out.protocolWarnings, undefined);
});

test("runDelegate surfaces a stop reason that is not end_turn", async () => {
  const out = await runDelegate({
    spec: "do the thing",
    mode: "agent",
    workspace: process.cwd(),
    clientFactory: scriptedFactory({ stopReason: "refusal", message: "no" }),
  });
  assert.equal(out.stopReason, "refusal");
});

test("runDelegate drops a non-string stopReason with a protocol warning", async () => {
  const out = await runDelegate({
    spec: "do the thing",
    mode: "agent",
    workspace: process.cwd(),
    clientFactory: scriptedFactory({ stopReason: { code: 7 }, message: "done" }),
  });
  assert.equal(out.stopReason, undefined);
  assert.equal(out.result, "done");
  assert.deepEqual(out.protocolWarnings, ["stopReason dropped: ACP requires a string stop reason"]);
});

// Also covers a well-formed entry passing the sanitizer whole.
test("runDelegate omits protocolWarnings when frames are well-formed", async () => {
  const out = await runDelegate({
    spec: "do it",
    mode: "agent",
    workspace: process.cwd(),
    clientFactory: scriptedFactory({ planEntries: [{ content: "ok", priority: "low", status: "in_progress" }] }),
  });
  assert.equal(out.protocolWarnings, undefined);
  assert.deepEqual(out.todos, [{ content: "ok", priority: "low", status: "in_progress" }]);
});

test("runDelegate reports a fully-completed todo stream as counts only", async () => {
  const out = await runDelegate({
    spec: "three steps",
    workspace: process.cwd(),
    clientFactory: todoFactory(TODO_LISTS),
  });
  // The full list on a 3/3 turn restates the counts entry by entry — counts carry it alone.
  assert.equal(out.todos, undefined);
  assert.deepEqual(out.todoProgress, { total: 3, completed: 3, inProgress: 0, pending: 0 });
  assert.equal(out.protocolWarnings, undefined);
});

test("runDelegate reports a turn that ends with todos still pending", async () => {
  const out = await runDelegate({
    spec: "three steps",
    workspace: process.cwd(),
    clientFactory: todoFactory(TODO_LISTS.slice(0, 2)),
  });
  assert.equal(out.stopReason, undefined);
  assert.deepEqual(out.todoProgress, { total: 3, completed: 1, inProgress: 1, pending: 1 });
  // Unfinished work is when the list earns its place: it names what remains.
  assert.equal(out.todos.length, 3);
  assert.deepEqual(out.todos.map((t) => t.status), ["completed", "in_progress", "pending"]);
});

test("runDelegate omits todo fields when the agent tracked none", async () => {
  const out = await runDelegate({
    spec: "one small thing",
    workspace: process.cwd(),
    clientFactory: todoFactory([]),
  });
  assert.equal(out.todos, undefined);
  assert.equal(out.todoProgress, undefined);
});

test("runDelegate takes a later plan update as the whole list", async () => {
  const out = await runDelegate({
    spec: "replan",
    workspace: process.cwd(),
    clientFactory: todoFactory([
      [{ content: "first", status: "completed" }],
      [{ content: "second", status: "pending" }],
    ]),
  });
  assert.deepEqual(out.todos, [{ content: "second", status: "pending" }]);
  assert.deepEqual(out.todoProgress, { total: 1, completed: 0, inProgress: 0, pending: 1 });
});

// An edit tool_call carries title "Edit File" and no locations, so the file it touched is only
// knowable from the diff frame that follows — which still feeds filesReportedByEditTools, in any
// mode. (The mode is not an enforced boundary; the diff is the source of truth, so it is reported
// the same whether the agent was asked to plan or to implement.)
test("runDelegate reports a plan-mode edit via filesReportedByEditTools from its diff frame", async () => {
  const out = await runDelegate({
    spec: "plan it",
    mode: "plan",
    workspace: process.cwd(),
    clientFactory: replayFactory([
      { sessionUpdate: "tool_call", toolCallId: "e1", kind: "edit", title: "Edit File", status: "pending" },
      { sessionUpdate: "tool_call_update", toolCallId: "e1", status: "completed",
        content: [{ type: "diff", path: path.join(process.cwd(), "docs", "plan.md") }] },
      msgChunk("Saved the plan."),
    ]),
  });
  assert.deepEqual(out.filesReportedByEditTools, ["docs/plan.md"]);
});

// A stub agent that makes one request of the bridge mid-turn, through the handler runDelegate hands it.
function askingFactory(handler, payload, message = "done") {
  return (opts) => {
    const client = stubClient("sess-asks");
    client.prompt = async () => {
      opts[handler](payload);
      client.emit("update", { update: { sessionUpdate: "agent_message_chunk", content: { text: message } } });
      return { stopReason: "end_turn" };
    };
    return client;
  };
}

test("runDelegate reports each question with text, and the option labels that are strings", async () => {
  const out = await runDelegate({
    spec: "task", workspace: process.cwd(),
    clientFactory: askingFactory("onQuestions", [
      { id: "q1", question: "TOML or JSON?", options: [{ id: "a", label: "TOML", description: "" }, { id: "b", label: 7 }, null, { id: "c", label: "JSON", description: "what the CLI reads today" }] },
      { id: "q2", question: "Which branch?", multiSelect: true },
      { id: "q3", question: "   " },
      { id: "q4", question: { text: "not a string" } },
      null,
    ]),
  });
  assert.deepEqual(out.questions, [
    { question: "TOML or JSON?", options: ["TOML", "JSON — what the CLI reads today"] },
    { question: "Which branch?", options: [], multiSelect: true },
  ]);
  assert.equal(out.protocolWarnings, undefined);
});

test("runDelegate omits questions when the request carries no question list", async () => {
  for (const questions of [undefined, "which?", []]) {
    const out = await runDelegate({ spec: "task", workspace: process.cwd(), clientFactory: askingFactory("onQuestions", questions) });
    assert.equal(out.questions, undefined);
  }
});

test("runDelegate keeps the agent's message as the result when the plan handed over is blank or not text", async () => {
  for (const planContent of [undefined, "  \n", { plan: "# Plan" }]) {
    const out = await runDelegate({
      spec: "task", mode: "plan", workspace: process.cwd(),
      clientFactory: askingFactory("onPlanHandoff", planContent, "plan ready"),
    });
    assert.equal(out.result, "plan ready");
  }
});
