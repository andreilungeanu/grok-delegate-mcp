import process from "node:process";
import { EventEmitter } from "node:events";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { AcpClient } from "../../src/acp-client.js";
import { runDelegate as rawRunDelegate } from "../../src/delegate.js";
import { delegateOutputShape } from "../output-shapes.js";

// Every result this suite produces is parsed against a strict copy of delegateOutputShape.
// Nothing else checks it: the shape is not declared to hosts, so a field added here but
// forgotten there would drift undocumented and no other test would notice.
export const strictOutput = z.object(delegateOutputShape).strict();
export const runDelegate = async (opts) => {
  const out = await rawRunDelegate(opts);
  strictOutput.parse(out);
  return out;
};

// A stub agent that completes an empty turn. Every stub factory starts from this and
// overwrites only the methods its test exercises, so the ACP surface is declared once:
// adding a method to AcpClient means editing one place, not every stub.
export function stubClient(sessionId = "sess") {
  const client = new EventEmitter();
  client.start = async () => {};
  client.initialize = async () => {};
  client.newSession = async () => ({ sessionId });
  client.setModel = async () => {};
  client.setConfigOption = async () => {};
  client.setMode = async () => {};
  client.prompt = async () => ({ stopReason: "end_turn" });
  client.getTranscript = () => "";
  client.stop = () => {};
  return client;
}

export function thinkingFactory() {
  return () => {
    const client = stubClient("sess-think");
    client.prompt = async () => {
      client.emit("update", { update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "SECRET-THOUGHT: planning" } } });
      client.emit("update", { update: { sessionUpdate: "tool_call", toolCallId: "t1", title: "Edit File", kind: "edit", status: "pending" } });
      client.emit("update", { update: { sessionUpdate: "tool_call_update", toolCallId: "t1", status: "completed" } });
      client.emit("update", { update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "done" } } });
      return { stopReason: "end_turn" };
    };
    return client;
  };
}

export function fakeFactory(opts) {
  return new AcpClient({
    ...opts,
    spawnSpec: {
      command: process.execPath,
      args: [fileURLToPath(new URL("./fake-acp.js", import.meta.url))],
      options: { shell: false },
    },
  });
}

export function rpcError(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

export const replayFactory = (updates) => () => {
  const client = stubClient("sess-replay");
  client.prompt = async () => {
    for (const update of updates) client.emit("update", { update });
    return { stopReason: "end_turn" };
  };
  return client;
};

export const msgChunk = (text) => ({ sessionUpdate: "agent_message_chunk", content: { type: "text", text } });
export const thoughtChunk = (text) => ({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text } });
export const toolCall = (toolCallId, status = "pending") => ({ sessionUpdate: "tool_call", toolCallId, title: "tool", status });
export const toolUpdate = (toolCallId, status) => ({ sessionUpdate: "tool_call_update", toolCallId, status });

export function promptTextFactory(track) {
  return (opts) => {
    const client = fakeFactory(opts);
    const origPrompt = client.prompt.bind(client);
    client.prompt = async (sessionId, blocks) => {
      track.blocks = blocks;
      track.promptText = blocks.find((b) => b.type === "text")?.text;
      return origPrompt(sessionId, blocks);
    };
    return client;
  };
}

// Each plan update is one whole todo list.
export function todoFactory(lists) {
  return () => {
    const client = stubClient("sess-todo");
    client.prompt = async () => {
      for (const entries of lists) client.emit("update", { update: { sessionUpdate: "plan", entries } });
      client.emit("update", { update: { sessionUpdate: "agent_message_chunk", content: { text: "done" } } });
      return { stopReason: "end_turn" };
    };
    return client;
  };
}

// Three steps worked in order, in the entry shape grok 2.0.6 sends: content, priority, status.
export const STEPS = ["Create b1.txt containing 'b1'", "Create b2.txt containing 'b2'", "Create b3.txt containing 'b3'"];
export const todoList = (...statuses) => STEPS.map((content, i) => ({ content, priority: "medium", status: statuses[i] }));
export const TODO_LISTS = [
  todoList("in_progress", "pending", "pending"),
  todoList("completed", "in_progress", "pending"),
  todoList("completed", "completed", "in_progress"),
  todoList("completed", "completed", "completed"),
];

export function modelListFactory(availableModels) {
  return () => {
    const client = stubClient("sess-models");
    client.newSession = async () => {
      if (availableModels !== undefined) client.sessionModels = { availableModels };
      return { sessionId: "sess-models" };
    };
    client.prompt = async () => {
      client.emit("update", { update: { sessionUpdate: "agent_message_chunk", content: { text: "ok" } } });
      return { stopReason: "end_turn" };
    };
    return client;
  };
}
