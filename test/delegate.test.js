import { test } from "node:test";
import assert from "node:assert/strict";
import process from "node:process";
import path from "node:path";
import { EventEmitter } from "node:events";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { writeFileSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { AcpClient } from "../src/acp-client.js";
import { isChildAlive } from "../src/proc.js";
import {
  strictOutput, runDelegate, stubClient, thinkingFactory, fakeFactory, rpcError, replayFactory,
  msgChunk, thoughtChunk, promptTextFactory, todoFactory, TODO_LISTS, modelListFactory,
} from "./fixtures/delegate-helpers.js";

// A real spawn, not a stub emit: the crash this covers depends on where the frame is handled.
// A stub calling client.emit() from inside prompt() has its throw caught by the prompt promise
// and only fails that delegation. Off the wire the same throw runs in the readline callback,
// where nothing is awaiting it — an uncaught exception that takes the MCP server down.
function malformedContentFactory() {
  return new AcpClient({
    spawnSpec: {
      command: process.execPath,
      args: [fileURLToPath(new URL("./fixtures/malformed-content-acp.js", import.meta.url))],
      options: { shell: false },
    },
  });
}

for (const scenario of ["non-object", "blocks"]) {
  test(`malformed ACP ${scenario} cannot terminate the bridge process`, () => {
    const runner = fileURLToPath(new URL("./fixtures/malformed-frame-runner.js", import.meta.url));
    const child = spawnSync(process.execPath, [runner, scenario], { encoding: "utf8", timeout: 10000 });
    assert.equal(child.status, 0, child.stderr || child.error?.message);
    const out = strictOutput.parse(JSON.parse(child.stdout));
    assert.equal(out.result, "done");
    if (scenario === "blocks") {
      assert.deepEqual(out.filesReportedByEditTools, ["valid.txt"]);
      assert.equal(out.protocolWarnings.length, 1, "malformed blocks share one diagnostic");
      assert.match(out.protocolWarnings[0], /tool content.*dropped/);
    }
  });
}

// hardCapMs keeps the failure fast. Without the guard this test does not fail, it hangs: the
// throw escapes the readline callback, so the end_turn reply on the next line is never read and
// the turn runs to the cap — an hour on the default.
test("a tool_call_update whose content is an object is ignored, not fatal", async () => {
  const out = await runDelegate({ workspace: process.cwd(),
    spec: "task",
    clientFactory: malformedContentFactory,
    hardCapMs: 8000,
  });
  assert.equal(out.result, "done");
  // The frame named a path, but it arrived in a shape ACP does not define. Nothing is reported
  // rather than reaching into it, and the turn still completes.
  assert.equal(out.filesReportedByEditTools, undefined);
});

// A stub is enough here, unlike the tool_call_update case above: this frame does not throw where
// it arrives, it throws later in the result builder, which is reached identically however the
// frame was delivered. entries as a string is the shape that gets furthest — it has a .length,
// so it passes the emptiness guard and reaches the sanitizer's forEach.
function malformedPlanFactory() {
  const client = stubClient("sess-plan-bad");
  client.prompt = async () => {
    client.emit("update", { update: { sessionUpdate: "plan", entries: "not-an-array" } });
    client.emit("update", { update: { sessionUpdate: "agent_message_chunk", content: { text: "done" } } });
    return { stopReason: "end_turn" };
  };
  return client;
}

test("a plan frame whose entries is not an array is reported, not fatal", async () => {
  const out = await runDelegate({ workspace: process.cwd(), spec: "task", clientFactory: malformedPlanFactory });
  // The sanitizer exists so a malformed plan frame cannot fail the call after the work is done.
  // A non-array entries defeated it by throwing before it could report anything.
  assert.equal(out.result, "done");
  assert.ok(
    out.protocolWarnings?.some((w) => /plan entries dropped/i.test(w)),
    `expected a dropped-entries warning, got ${JSON.stringify(out.protocolWarnings)}`
  );
  assert.equal(out.todos, undefined);
  assert.equal(out.todoProgress, undefined);
});

test("runDelegate returns assembled result for a fresh session", async () => {
  const out = await runDelegate({ spec: "do the thing", mode: "agent", workspace: process.cwd(), clientFactory: fakeFactory });
  assert.equal(out.stopReason, undefined);
  assert.equal(out.sessionId, "sess-1");
  assert.equal(out.result, "done");
  assert.equal(out.resultSource, undefined);
  assert.equal(out.resumed, undefined);
  assert.equal(out.plan, undefined);
  assert.deepEqual(out.filesReportedByEditTools, ["hello.txt"]);
});

test("an error the agent answers with names the request and its JSON-RPC code", async () => {
  await assert.rejects(
    runDelegate({
      spec: "task", workspace: process.cwd(),
      clientFactory: () => {
        const client = fakeFactory({});
        const prompt = client.prompt.bind(client);
        // Not a block array, which the fake agent refuses with -32603 off the wire.
        client.prompt = (sessionId) => prompt(sessionId, "not blocks");
        return client;
      },
    }),
    (err) => {
      assert.equal(err.reason, "agent-error");
      assert.match(err.message, /^Internal error \(session\/prompt JSON-RPC -32603\)/);
      return true;
    },
  );
});

test("runDelegate leaves an existing reason alone and tags nothing without an rpc code", async () => {
  const factory = () => {
    const client = stubClient();
    client.start = async () => { throw new Error("spawn failed"); };
    return client;
  };
  await assert.rejects(
    runDelegate({ spec: "task", workspace: process.cwd(), clientFactory: factory }),
    (err) => {
      assert.equal(err.reason, undefined);
      return true;
    }
  );
  await assert.rejects(
    runDelegate({
      spec: "task", model: "no-such-model", workspace: process.cwd(),
      clientFactory: modelListFactory([{ modelId: "composer-2.5" }]),
    }),
    (err) => {
      assert.equal(err.reason, "unknown-model");
      return true;
    }
  );
});

// The id is assigned at session/new, before the model and config calls that raise this — so the
// session is live and resumable, and the hint used to be reserved for stalls and exits.
test("a failure after the session exists still names the id to resume", async () => {
  await assert.rejects(
    runDelegate({
      spec: "task", model: "no-such-model", workspace: process.cwd(),
      clientFactory: modelListFactory([{ modelId: "composer-2.5" }]),
    }),
    (err) => {
      assert.equal(err.reason, "unknown-model");
      assert.match(err.message, /Resume with resumeSessionId /);
      return true;
    }
  );
});

test("runDelegate surfaces the agent-assigned title as progress, not in the result", async () => {
  const progress = [];
  const factory = () => {
    const client = stubClient("sess-titled");
    client.prompt = async () => {
      client.emit("update", { update: { sessionUpdate: "session_info_update", title: "File Creator" } });
      client.emit("update", { update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "done" } } });
      return { stopReason: "end_turn" };
    };
    return client;
  };
  const out = await runDelegate({ spec: "task", workspace: process.cwd(), clientFactory: factory, onProgress: (m) => progress.push(m) });
  // The title is a live label (and timeout forensics); in the result it arrives too late to
  // help and has been measured contradicting the answer.
  assert.equal(out.sessionTitle, undefined);
  assert.ok(progress.includes("turn titled: File Creator"), `expected title progress line, got ${JSON.stringify(progress)}`);
  assert.equal(out.result, "done");
});

test("runDelegate calls onProgress on agent message chunks and tool-call updates", async () => {
  const progress = [];
  const out = await runDelegate({
    spec: "do the thing",
    mode: "agent",
    workspace: process.cwd(),
    clientFactory: fakeFactory,
    onProgress: (msg) => progress.push(msg),
  });
  assert.equal(out.result, "done");
  assert.ok(progress.some((m) => m.includes("done")), "expected message-chunk progress");
  assert.ok(progress.some((m) => m.includes("editing hello.txt")), "expected tool-call progress");
});

async function collectProgress(updates, opts = {}) {
  const progress = [];
  await runDelegate({
    spec: "do the thing",
    mode: "agent",
    workspace: process.cwd(),
    clientFactory: replayFactory(updates),
    onProgress: (m) => progress.push(m),
    ...opts,
  });
  return progress;
}

test("runDelegate joins streamed fragments into complete-sentence progress", async () => {
  const progress = await collectProgress([
    thoughtChunk("checking the call si"),
    thoughtChunk("tes in src/api. Then the tests"),
    msgChunk("Convert"),
    msgChunk("ing getUser to asy"),
    msgChunk("nc now. Updating expo"),
    msgChunk("rts next"),
  ]);
  assert.ok(progress.includes("thinking: checking the call sites in src/api."), "thought fragments joined at sentence boundary");
  assert.ok(progress.includes("Grok: Converting getUser to async now."), "message fragments joined at sentence boundary");
  assert.ok(progress.includes("Grok: Updating exports next"), "trailing buffer flushed at end of turn");
  assert.ok(!progress.some((m) => m.includes("asy") && !m.includes("async")), "no mid-word fragments emitted");
});

test("runDelegate splits cursor thought summaries that arrive with no separator", async () => {
  const progress = await collectProgress([
    thoughtChunk("This mismatch prevents the utility from receiving its expected input."),
    thoughtChunk("A concrete bug was identified in write-settings-conf."),
    thoughtChunk("The script only reads from standard input."),
  ]);
  assert.ok(progress.includes("thinking: This mismatch prevents the utility from receiving its expected input."), "first summary emits as its own line");
  assert.ok(!progress.some((m) => m.includes("input.A")), "no jammed sentence boundaries");
});

test("runDelegate throttles progress: newest sentence wins, middle ones drop", async () => {
  const progress = await collectProgress(
    [msgChunk("First point. Second point. Third point. ")],
    { progressThrottleMs: 60000 },
  );
  assert.ok(progress.includes("Grok: First point."), "first sentence emits immediately");
  assert.ok(!progress.includes("Grok: Second point."), "throttled middle sentence is dropped");
  assert.ok(progress.includes("Grok: Third point."), "latest pending sentence flushes at end of turn");
});

test("runDelegate skips markdown structure in progress (tables, headings, fences, bullets)", async () => {
  const progress = await collectProgress([
    msgChunk("| Privileged ops | 23 bash sbin scripts |\n"),
    msgChunk("## Assessment\n"),
    msgChunk("```\ncode line\n```\n"),
    msgChunk("- bullet item\n"),
    msgChunk("The build script downloads binaries without checksums.\n"),
  ]);
  assert.ok(!progress.some((m) => m.includes("Privileged ops")), "table rows are not progress");
  assert.ok(!progress.some((m) => m.includes("Assessment")), "headings are not progress");
  assert.ok(!progress.some((m) => m.includes("bullet item")), "bullets are not progress");
  assert.ok(progress.includes("Grok: The build script downloads binaries without checksums."), "prose still flows through");
});

test("runDelegate includes the tool location in running: progress when present", async () => {
  const progress = await collectProgress([
    { sessionUpdate: "tool_call", toolCallId: "t1", title: "Read File", kind: "read", status: "pending", locations: [{ path: "src/api/user.js" }] },
    { sessionUpdate: "tool_call", toolCallId: "t2", title: "grep", kind: "search", status: "pending", rawInput: {} },
  ]);
  assert.ok(progress.includes("running: Read File — src/api/user.js"), "location path shown");
  assert.ok(progress.includes("running: grep"), "bare label when the agent sends no location");
});

test("a multi-line tool title is reported as one line", async () => {
  // A terminal tool's title is the command the agent sent, and it sends a multi-line script
  // verbatim. Both readers of this take one line: the progress notification, and the "last tool
  // call" line a stall error carries.
  const title = ["npm run build", "  --workspace=api", "", "  --silent"].join("\n");
  const progress = await collectProgress([
    { sessionUpdate: "tool_call", toolCallId: "t1", title, kind: "execute", status: "pending" },
  ]);
  const line = progress.find((m) => m.startsWith("running: "));
  assert.ok(line, "the tool call must be reported");
  assert.ok(!/[\r\n]/.test(line), `the reported command must be one line, got ${JSON.stringify(line)}`);
  assert.equal(line, "running: npm run build --workspace=api --silent");
});

// cursor-agent's tool_call carries only the tool kind ("Terminal", "Edit File"); the command or
// path follows on the next tool_call_update for the same id. Frame shapes as measured in
// docs/improvement-research-2026-11-09.md (F2).
test("the command and path from a tool_call_update replace the generic tool_call title", async () => {
  const progress = await collectProgress([
    { sessionUpdate: "tool_call", toolCallId: "t1", title: "Terminal", kind: "execute", status: "pending", rawInput: {} },
    { sessionUpdate: "tool_call_update", toolCallId: "t1", title: "`npm test`", rawInput: { command: "npm test" } },
    { sessionUpdate: "tool_call_update", toolCallId: "t1", status: "completed" },
    { sessionUpdate: "tool_call", toolCallId: "t2", title: "Edit File", kind: "edit", status: "pending", rawInput: {} },
    { sessionUpdate: "tool_call_update", toolCallId: "t2", title: "Edit `src/a.js`", rawInput: { path: "src/a.js" }, locations: [{ path: "src/a.js" }] },
  ]);
  const running = progress.filter((m) => m.startsWith("running: "));
  assert.deepEqual(running, [
    "running: Terminal",
    "running: `npm test`",
    "running: Edit File",
    "running: Edit `src/a.js`",
  ], "each refresh reported once; the path is not repeated when the title already names it");
});

test("a late update from an earlier tool call does not relabel the newer one", async () => {
  const progress = await collectProgress([
    { sessionUpdate: "tool_call", toolCallId: "t1", title: "Terminal", kind: "execute", status: "pending" },
    { sessionUpdate: "tool_call", toolCallId: "t2", title: "Read File", kind: "read", status: "pending", locations: [{ path: "b.js" }] },
    { sessionUpdate: "tool_call_update", toolCallId: "t1", title: "`npm test`" },
  ]);
  const running = progress.filter((m) => m.startsWith("running: "));
  assert.deepEqual(running, ["running: Terminal", "running: Read File — b.js"]);
});

test("a timeout names the command from the tool_call_update as the last tool call", async () => {
  await assert.rejects(
    () => runDelegate({
      spec: "hang",
      workspace: process.cwd(),
      clientFactory: hangingFactory({
        emit: (client) => {
          client.emit("update", { update: { sessionUpdate: "tool_call", toolCallId: "t1", title: "Terminal", kind: "execute", status: "pending", rawInput: {} } });
          client.emit("update", { update: { sessionUpdate: "tool_call_update", toolCallId: "t1", title: "`npm test`", rawInput: { command: "npm test" } } });
        },
      }),
      handshakeMs: 10000,
      hardCapMs: 300,
      heartbeatMs: 0,
    }),
    (err) => {
      assert.equal(err.reason, "hard-cap");
      assert.match(err.message, /last tool call: `npm test`\./);
      return true;
    }
  );
});

test("the last tool call in a timeout error is capped like the progress line", async () => {
  const script = "python - <<'EOF'\n" + "print('x' * 80)\n".repeat(400) + "EOF";
  await assert.rejects(
    () => runDelegate({
      spec: "hang",
      workspace: process.cwd(),
      clientFactory: hangingFactory({
        emit: (client) => {
          client.emit("update", { update: { sessionUpdate: "tool_call", toolCallId: "t1", title: "Terminal", kind: "execute", status: "pending" } });
          client.emit("update", { update: { sessionUpdate: "tool_call_update", toolCallId: "t1", title: script } });
        },
      }),
      handshakeMs: 10000,
      hardCapMs: 300,
      heartbeatMs: 0,
    }),
    (err) => {
      const label = /last tool call: (.*?)\.(?: The agent| Resume|$)/s.exec(err.message)?.[1];
      assert.ok(label, err.message.slice(0, 300));
      assert.ok(label.startsWith("python - <<'EOF' print("), label.slice(0, 60));
      assert.ok(label.length <= 200, `label is ${label.length} chars`);
      return true;
    }
  );
});

test("runDelegate survives a throwing onProgress callback", async () => {
  const out = await runDelegate({
    spec: "do the thing",
    mode: "agent",
    workspace: process.cwd(),
    clientFactory: fakeFactory,
    onProgress: () => { throw new Error("progress boom"); },
  });
  assert.equal(out.result, "done");
});

function replayHistoryFactory() {
  return (opts) => {
    const client = fakeFactory(opts);
    const origLoad = client.loadSession.bind(client);
    client.loadSession = async (sessionId, cwd) => {
      const res = await origLoad(sessionId, cwd);
      client.emit("update", {
        update: { sessionUpdate: "agent_message_chunk", content: { text: "PRIOR " } },
      });
      client.emit("update", {
        update: {
          sessionUpdate: "plan",
          entries: [{ content: "stale replayed plan", priority: "low", status: "pending" }],
        },
      });
      return res;
    };
    client.prompt = async () => {
      client.emit("update", {
        update: { sessionUpdate: "agent_message_chunk", content: { text: "NEW" } },
      });
      return { stopReason: "end_turn" };
    };
    return client;
  };
}

test("runDelegate resumed result excludes replayed session history", async () => {
  const out = await runDelegate({
    spec: "continue",
    mode: "agent",
    resumeSessionId: "sess-resumed",
    workspace: process.cwd(),
    clientFactory: replayHistoryFactory(),
  });
  assert.equal(out.resumed, true);
  assert.equal(out.result, "NEW");
  assert.ok(!out.result.includes("PRIOR "));
  assert.equal(out.plan, undefined);
});

test("runDelegate rejects a workspace that does not exist", async () => {
  const track = {};
  await assert.rejects(
    runDelegate({
      spec: "do it",
      mode: "agent",
      workspace: path.join(process.cwd(), "no_such_dir_12345"),
      clientFactory: promptTextFactory(track),
    }),
    (err) => err.reason === "invalid-workspace" && /does not exist/.test(err.message),
  );
  assert.equal(track.promptText, undefined, "rejected before the agent was spawned");
});

test("runDelegate rejects a workspace that is a file", async () => {
  await assert.rejects(
    runDelegate({
      spec: "do it",
      mode: "agent",
      workspace: fileURLToPath(import.meta.url),
      clientFactory: promptTextFactory({}),
    }),
    (err) => err.reason === "invalid-workspace" && /is not a directory/.test(err.message),
  );
});

test("runDelegate rejects a blank spec before spending a session", async () => {
  const track = {};
  await assert.rejects(
    runDelegate({
      spec: "   \n\t ",
      mode: "agent",
      workspace: process.cwd(),
      clientFactory: promptTextFactory(track),
    }),
    (err) => err.reason === "invalid-spec" && /empty/.test(err.message),
  );
  assert.equal(track.promptText, undefined, "rejected before the agent was spawned");
});

test("runDelegate sends a brief that names a path as written", async () => {
  const track = {};
  await runDelegate({
    spec: "fix the bug in missing/brief.md",
    mode: "agent",
    workspace: process.cwd(),
    clientFactory: promptTextFactory(track),
  });
  assert.equal(track.promptText, "fix the bug in missing/brief.md");
});

// The contract spec-as-path used to break: a brief is the prompt, whatever it looks like. This
// pins the case the old path detection got wrong — a spec that is itself an existing file name.
test("runDelegate sends a spec literally even when a file of that name exists", async () => {
  const inlineSpec = "brief.md";
  const specPath = path.join(process.cwd(), inlineSpec);
  writeFileSync(specPath, "file contents must not be used\n");
  const track = {};
  try {
    await runDelegate({
      spec: inlineSpec,
      mode: "agent",
      workspace: process.cwd(),
      clientFactory: promptTextFactory(track),
    });
    assert.equal(track.promptText, inlineSpec);
  } finally {
    try { unlinkSync(specPath); } catch {}
  }
});

function exitDuringPromptFactory() {
  return (opts) => {
    const client = fakeFactory(opts);
    client.prompt = () => new Promise(() => {
      client.emit("exit", { code: 1, signal: null, stderr: "boom-trace" });
    });
    return client;
  };
}

test("runDelegate rejects promptly when agent exits during prompt", async () => {
  const start = Date.now();
  await assert.rejects(
    () => runDelegate({
      spec: "do the thing",
      mode: "agent",
      workspace: process.cwd(),
      clientFactory: exitDuringPromptFactory(),
    }),
    (err) => {
      assert.equal(err.reason, "agent-exit");
      assert.match(err.message, /agent exited \(code=1\)/);
      assert.match(err.message, /boom-trace/);
      return true;
    }
  );
  assert.ok(Date.now() - start < 2000, "expected fail-fast rejection, not full timeout");
});

function failingPromptFactory() {
  return (opts) => {
    const client = fakeFactory(opts);
    client.prompt = async () => { throw new Error("prompt failed"); };
    return client;
  };
}

test("runDelegate leaves the ACP transcript out of the error by default", async () => {
  delete process.env.GROK_DELEGATE_TRANSCRIPT;
  await assert.rejects(
    () => runDelegate({
      spec: "do the thing",
      mode: "agent",
      workspace: process.cwd(),
      clientFactory: failingPromptFactory(),
    }),
    (err) => {
      assert.match(err.message, /prompt failed/);
      assert.doesNotMatch(err.message, /recent ACP transcript/);
      return true;
    }
  );
});

test("runDelegate appends the transcript when GROK_DELEGATE_TRANSCRIPT is set", async () => {
  process.env.GROK_DELEGATE_TRANSCRIPT = "12";
  try {
    await assert.rejects(
      () => runDelegate({
        spec: "do the thing",
        mode: "agent",
        workspace: process.cwd(),
        clientFactory: failingPromptFactory(),
      }),
      (err) => {
        assert.match(err.message, /prompt failed/);
        assert.match(err.message, /--- recent ACP transcript \(last 12 frames\) ---/);
        assert.match(err.message, / out /);
        assert.match(err.message, / in /);
        return true;
      }
    );
  } finally {
    delete process.env.GROK_DELEGATE_TRANSCRIPT;
  }
});

// The same variable is read twice — recording in jsonrpc.js, attachment here. A non-numeric
// value must read as on at the default depth in both places, not on in one and off in the other.
test("runDelegate appends the transcript when GROK_DELEGATE_TRANSCRIPT is a non-numeric string", async () => {
  process.env.GROK_DELEGATE_TRANSCRIPT = "true";
  try {
    await assert.rejects(
      () => runDelegate({
        spec: "do the thing",
        mode: "agent",
        workspace: process.cwd(),
        clientFactory: failingPromptFactory(),
      }),
      (err) => {
        assert.match(err.message, /--- recent ACP transcript \(last 50 frames\) ---/);
        return true;
      }
    );
  } finally {
    delete process.env.GROK_DELEGATE_TRANSCRIPT;
  }
});

function abortablePromptFactory({ onAbortReady, track }) {
  return () => {
    const client = stubClient("sess-abort");
    client.cancel = async () => {};
    client.child = { pid: null, exitCode: null, signalCode: null, kill() {} };
    client.prompt = () => new Promise((resolve) => { onAbortReady?.(resolve); });
    client.stop = () => { track.stopped = true; };
    return client;
  };
}

test("runDelegate rejects with aborted when signal fires during prompt", async () => {
  const track = {};
  const ac = new AbortController();
  let resolvePrompt;
  const run = runDelegate({
    spec: "task",
    mode: "agent",
    workspace: process.cwd(),
    signal: ac.signal,
    clientFactory: abortablePromptFactory({
      track,
      onAbortReady: (resolve) => { resolvePrompt = resolve; },
    }),
  });
  await new Promise((r) => setTimeout(r, 50));
  ac.abort();
  await assert.rejects(run, (err) => {
    assert.equal(err.reason, "aborted");
    return true;
  });
  assert.equal(track.stopped, true);
  resolvePrompt?.({ stopReason: "end_turn" });
});

// The stub has no setup gate, so its set_mode reply reaches runDelegate after the abort.
test("setup that an abort orphaned arms no heartbeat", async () => {
  const ac = new AbortController();
  let releaseMode;
  let returned = false;
  const late = [];
  const run = runDelegate({
    spec: "task", workspace: process.cwd(), signal: ac.signal, heartbeatMs: 10,
    onProgress: (m) => { if (returned) late.push(m); },
    clientFactory: () => {
      const client = stubClient("sess-orphan");
      client.setMode = () => new Promise((resolve) => { releaseMode = resolve; });
      return client;
    },
  });
  while (!releaseMode) await new Promise((r) => setTimeout(r, 5));
  ac.abort();
  await assert.rejects(run, { reason: "aborted" });
  returned = true;
  releaseMode({});
  await new Promise((r) => setTimeout(r, 80));
  assert.deepEqual(late, []);
});

test("runDelegate rejects immediately when signal is already aborted", async () => {
  const ac = new AbortController();
  ac.abort();
  let factoryCalls = 0;
  await assert.rejects(
    () => runDelegate({
      spec: "task",
      mode: "agent",
      workspace: process.cwd(),
      signal: ac.signal,
      clientFactory: () => { factoryCalls++; return new EventEmitter(); },
    }),
    (err) => {
      assert.equal(err.reason, "aborted");
      return true;
    }
  );
  assert.equal(factoryCalls, 0);
});

test("runDelegate streams todo progress as it arrives", async () => {
  const seen = [];
  await runDelegate({
    spec: "three steps",
    workspace: process.cwd(),
    clientFactory: todoFactory(TODO_LISTS),
    onProgress: (m) => seen.push(m),
  });
  const todoMessages = seen.filter((m) => m.startsWith("todo"));
  assert.deepEqual(todoMessages, [
    "todo 1/3: Create b1.txt containing 'b1'",
    "todo 2/3: Create b2.txt containing 'b2'",
    "todo 3/3: Create b3.txt containing 'b3'",
    "todos 3/3 complete",
  ]);
});

test("todo progress messages are omitted when the agent tracks none", async () => {
  const seen = [];
  await runDelegate({
    spec: "one small thing",
    workspace: process.cwd(),
    clientFactory: todoFactory([]),
    onProgress: (m) => seen.push(m),
  });
  assert.equal(seen.filter((m) => m.startsWith("todo")).length, 0);
});

test("heartbeat names the in-progress todo during a silent turn", async () => {
  const lines = [];
  const factory = () => {
    const client = stubClient("sess-hb");
    client.prompt = () => {
      client.emit("update", { update: { sessionUpdate: "plan", entries: [
        { content: "Set up fixtures", status: "completed" },
        { content: "Run integration tests", status: "in_progress" },
      ] } });
      return new Promise(() => {});
    };
    return client;
  };
  await assert.rejects(
    () => runDelegate({
      spec: "hang",
      workspace: process.cwd(),
      clientFactory: factory,
      handshakeMs: 10000,
      hardCapMs: 700,
      heartbeatMs: 100,
      onProgress: (m) => lines.push(m),
    }),
    (err) => err.reason === "hard-cap"
  );
  const beats = lines.filter((l) => l.startsWith("still working"));
  assert.ok(beats.length >= 2, `expected repeated heartbeats, got ${JSON.stringify(beats)}`);
  assert.match(beats[0], /todo 2\/2: Run integration tests/);
});

function hangingFactory({ todos: lists = [], emit, title, loadFails } = {}) {
  return () => {
    const client = stubClient("sess-forensics");
    client.loadSession = async () => {
      if (loadFails) throw Object.assign(rpcError(-32603, "Path not found: os error 3"), { dataCode: "FS_NOT_FOUND" });
    };
    client.cancel = async () => {};
    client.prompt = () => {
      if (title) client.emit("update", { update: { sessionUpdate: "session_info_update", title } });
      for (const entries of lists) client.emit("update", { update: { sessionUpdate: "plan", entries } });
      emit?.(client);
      return new Promise(() => {});
    };
    return client;
  };
}

test("hard-cap error in plan mode leaves the plan's steps out of its todo count", async () => {
  await assert.rejects(
    () => runDelegate({
      spec: "hang", mode: "plan", workspace: process.cwd(),
      clientFactory: hangingFactory({ todos: TODO_LISTS.slice(0, 2) }),
      handshakeMs: 10000, hardCapMs: 300, heartbeatMs: 0,
    }),
    (err) => {
      assert.equal(err.reason, "hard-cap");
      assert.doesNotMatch(err.message, /todos completed/);
      return true;
    }
  );
});

test("hard-cap error reports todo progress, files touched and the resume id", async () => {
  await assert.rejects(
    () => runDelegate({
      spec: "hang",
      workspace: process.cwd(),
      clientFactory: hangingFactory({
        todos: TODO_LISTS.slice(0, 2),
        emit: (client) => client.emit("update", { update: {
          sessionUpdate: "tool_call_update", toolCallId: "t1", status: "in_progress",
          content: [{ type: "diff", path: "b1.txt" }],
        } }),
      }),
      handshakeMs: 10000,
      hardCapMs: 300,
      heartbeatMs: 0,
    }),
    (err) => {
      assert.equal(err.reason, "hard-cap");
      assert.match(err.message, /1 of 3 todos completed/);
      assert.match(err.message, /todo 2\/3: Create b2\.txt/);
      assert.match(err.message, /Files reported edited: b1\.txt/);
      assert.match(err.message, /Resume with resumeSessionId sess-forensics/);
      assert.match(err.message, /raise GROK_DELEGATE_HARD_CAP_MS; a command left in the background stops when the turn ends\./);
      return true;
    }
  );
});

test("timeout error names the turn and a resume that had already failed", async () => {
  await assert.rejects(
    () => runDelegate({
      spec: "hang",
      resumeSessionId: "stale-id",
      workspace: process.cwd(),
      clientFactory: hangingFactory({ title: "Auth Refactor", loadFails: true }),
      handshakeMs: 10000,
      hardCapMs: 300,
      heartbeatMs: 0,
    }),
    (err) => {
      assert.match(err.message, /titled this turn "Auth Refactor"/);
      assert.match(err.message, /Note: the agent has no session stale-id, so a fresh session was opened/);
      assert.match(err.message, /without that earlier work./);
      assert.match(err.message, /Resume with resumeSessionId sess-forensics/);
      return true;
    }
  );
});

test("timeout error stays quiet about resume and title when neither applies", async () => {
  await assert.rejects(
    () => runDelegate({
      spec: "hang",
      workspace: process.cwd(),
      clientFactory: hangingFactory(),
      handshakeMs: 10000,
      hardCapMs: 300,
      heartbeatMs: 0,
    }),
    (err) => {
      assert.doesNotMatch(err.message, /titled this turn/);
      assert.doesNotMatch(err.message, /had already failed/);
      return true;
    }
  );
});

test("an aborted error names its resume id without the stall forensics", async () => {
  const controller = new AbortController();
  setTimeout(() => controller.abort(), 150);
  await assert.rejects(
    () => runDelegate({
      spec: "hang",
      workspace: process.cwd(),
      clientFactory: hangingFactory({ todos: TODO_LISTS.slice(0, 1) }),
      handshakeMs: 10000,
      hardCapMs: 10000,
      heartbeatMs: 0,
      signal: controller.signal,
    }),
    (err) => {
      assert.equal(err.reason, "aborted");
      assert.equal(err.message, "delegation aborted by MCP host. Resume with resumeSessionId sess-forensics.");
      return true;
    }
  );
});

test("timeout forensics stay quiet when the agent tracked no todos", async () => {
  await assert.rejects(
    () => runDelegate({
      spec: "hang",
      workspace: process.cwd(),
      clientFactory: hangingFactory(),
      handshakeMs: 10000,
      hardCapMs: 300,
      heartbeatMs: 0,
    }),
    (err) => {
      assert.doesNotMatch(err.message, /todos completed/);
      assert.doesNotMatch(err.message, /Files reported edited/);
      assert.match(err.message, /can emit nothing over ACP until it exits/);
      return true;
    }
  );
});

test("onPromptSent fires once with the session id, after the session opens and before the turn ends", async () => {
  const events = [];
  await runDelegate({
    spec: "do the thing",
    workspace: process.cwd(),
    clientFactory: fakeFactory,
    onSessionReady: (id) => events.push(`session ${id}`),
    onPromptSent: (id) => events.push(`prompt ${id}`),
    onTurnEnd: () => events.push("turn end"),
  });
  events.push("settled");
  assert.deepEqual(events, ["session sess-1", "prompt sess-1", "turn end", "settled"]);
});

test("onPromptSent carries why a resumed id ran as a fresh session, and nothing for one that did not", async () => {
  const notes = [];
  const run = (resumeSessionId) => runDelegate({
    spec: "do the thing", workspace: process.cwd(), resumeSessionId, clientFactory: fakeFactory,
    onPromptSent: (_id, note) => notes.push(note),
  });
  await run("unknown");
  await run(undefined);
  assert.equal(notes[0], "the agent has no session unknown, so a fresh session was opened without that earlier work.");
  assert.equal(notes[1], undefined);
});

test("a stop that could not confirm the agent exited is a protocol warning on the result", async () => {
  const out = await runDelegate({
    spec: "task", workspace: process.cwd(),
    clientFactory: () => { const client = stubClient("sess-x"); client.stop = async () => false; return client; },
  });
  assert.ok(out.protocolWarnings.some((w) => /could not confirm that it and its processes exited/.test(w)), String(out.protocolWarnings));
});

test("onPromptSent does not fire for a delegation whose model is rejected", async () => {
  let sent = 0;
  await assert.rejects(() => runDelegate({
    spec: "go",
    workspace: process.cwd(),
    model: "gpt-9-imaginary",
    clientFactory: modelListFactory([{ modelId: "composer-2.5" }]),
    onPromptSent: () => { sent++; },
  }), (err) => err.reason === "unknown-model");
  assert.equal(sent, 0);
});

// session/load replays the previous turn: measured 23 frames, incl. tool_call with
// synthetic "replay-0-N" ids and tool_call_update carrying real diff blocks.
function loadReplayFactory() {
  const client = stubClient("sess-new");
  const replay = () => {
    client.emit("update", { update: { sessionUpdate: "user_message_chunk", content: { text: "earlier request" } } });
    client.emit("update", { update: { sessionUpdate: "tool_call", toolCallId: "replay-0-2", title: "Edit File", status: "pending" } });
    client.emit("update", { update: { sessionUpdate: "tool_call_update", toolCallId: "replay-0-2", status: "completed",
      content: [{ type: "diff", path: "from-a-previous-turn.txt" }] } });
    client.emit("update", { update: { sessionUpdate: "agent_message_chunk", content: { text: "stale result text" } } });
  };
  client.loadSession = async () => { replay(); return {}; };
  client.prompt = async () => {
    client.emit("update", { update: { sessionUpdate: "agent_message_chunk", content: { text: "fresh answer" } } });
    return { stopReason: "end_turn" };
  };
  return () => client;
}

test("replayed session/load frames do not leak into the result or touched files", async () => {
  const progress = [];
  const out = await runDelegate({
    spec: "continue",
    workspace: process.cwd(),
    resumeSessionId: "sess-old",
    clientFactory: loadReplayFactory(),
    onProgress: (m) => progress.push(m),
  });
  // The reset before the prompt cannot unsend a notification, so replayed frames must
  // never reach onProgress in the first place.
  assert.deepEqual(progress.filter((m) => /Edit File|from-a-previous-turn/.test(m)), []);
  assert.equal(out.result, "fresh answer");
  assert.equal(out.resultSource, undefined);
  assert.equal(out.filesReportedByEditTools, undefined, "replayed diff frames must not surface as this turn's edits");
  assert.equal(out.resumed, true);
});

// The same rule as above, over the real fake-acp subprocess rather than a hand stub: the replay
// arrives through an actual ACP transport, so this also covers the client's own framing.
test("a diff replayed during session/load stays out of the resumed turn's reported files", async () => {
  const replayTouchedFactory = () => (opts) => {
    const client = fakeFactory(opts);
    const origLoad = client.loadSession.bind(client);
    client.loadSession = async (sessionId, cwd) => {
      const res = await origLoad(sessionId, cwd);
      client.emit("update", {
        update: {
          sessionUpdate: "tool_call_update",
          content: [{ type: "diff", path: "stale-replay.txt" }],
        },
      });
      return res;
    };
    return client;
  };
  const out = await runDelegate({
    spec: "continue",
    mode: "agent",
    resumeSessionId: "sess-resumed",
    workspace: process.cwd(),
    clientFactory: replayTouchedFactory(),
  });
  assert.equal(out.resumed, true);
  assert.deepEqual(out.filesReportedByEditTools, ["hello.txt"]);
  assert.ok(!out.filesReportedByEditTools.includes("stale-replay.txt"));
});

test("a non-positive hard cap falls back to the default instead of firing instantly", async () => {
  // Number("") is 0, so a blank env var would arm a zero-length deadline that fails every call.
  const prev = process.env.GROK_DELEGATE_HARD_CAP_MS;
  process.env.GROK_DELEGATE_HARD_CAP_MS = "0";
  try {
    const out = await runDelegate({ workspace: process.cwd(), spec: "hi", clientFactory: thinkingFactory(), heartbeatMs: 0 });
    assert.equal(out.result, "done");
  } finally {
    if (prev === undefined) delete process.env.GROK_DELEGATE_HARD_CAP_MS;
    else process.env.GROK_DELEGATE_HARD_CAP_MS = prev;
  }
});

test("frames arriving after the prompt settles do not mutate the finished turn", async () => {
  // A late tool_call_update carrying a diff used to be folded into the result while it was
  // still being assembled across awaits.
  let emitLate;
  const clientFactory = () => {
    const client = stubClient("sess-late");
    client.prompt = async () => {
      client.emit("update", { update: { sessionUpdate: "agent_message_chunk", content: { text: "answer" } } });
      emitLate = () => client.emit("update", {
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId: "late",
          status: "completed",
          content: [{ type: "diff", path: "ghost.js" }],
        },
      });
      return { stopReason: "end_turn" };
    };
    return client;
  };
  const out = await runDelegate({
    spec: "task",
    workspace: process.cwd(),
    clientFactory,
    heartbeatMs: 0,
    onProgress: () => emitLate?.(),
  });
  assert.equal(out.result, "answer");
  assert.equal(out.filesReportedByEditTools, undefined, "a frame after the turn belongs to no turn");
});

test("a delegation without a workspace is refused before anything is spawned", async () => {
  // The server's own cwd under npx or a plugin launch is a cache directory or the user's home,
  // so a defaulted workspace put an auto-approved agent to work on a tree nobody asked about
  // while every layer reported success.
  let spawned = false;
  const clientFactory = () => { spawned = true; return {}; };
  for (const workspace of [undefined, "", "   "]) {
    await assert.rejects(
      () => runDelegate({ spec: "task", workspace, clientFactory }),
      (err) => err.reason === "invalid-workspace" && /workspace is required/.test(err.message)
    );
  }
  assert.equal(spawned, false, "the workspace check must run before the agent is spawned");
});

test("a cancel that arrives before the prompt is sent stops the prompt from going out", async () => {
  let client;
  const prev = process.env.GROK_DELEGATE_TRANSCRIPT;
  process.env.GROK_DELEGATE_TRANSCRIPT = "50";
  let out;
  let promptSent = false;
  try {
    out = await runDelegate({
      spec: "do the thing", workspace: process.cwd(),
      clientFactory: (opts) => (client = fakeFactory(opts)),
      onSessionReady: (sid) => { client.cancel(sid); },
      onPromptSent: () => { promptSent = true; },
    });
  } finally {
    if (prev === undefined) delete process.env.GROK_DELEGATE_TRANSCRIPT;
    else process.env.GROK_DELEGATE_TRANSCRIPT = prev;
  }
  const sent = client.peer.getLog().filter((e) => e.dir === "out").map((e) => JSON.parse(e.line).method);
  assert.ok(sent.includes("session/cancel"), JSON.stringify(sent));
  assert.ok(!sent.includes("session/prompt"), `no prompt may follow the cancel: ${JSON.stringify(sent)}`);
  assert.equal(promptSent, false);
  assert.equal(out.stopReason, "cancelled");
  assert.equal(out.result, "");
  assert.equal(out.filesReportedByEditTools, undefined);
  assert.ok(!(out.protocolWarnings ?? []).some((w) => /without emitting any message/.test(w)), JSON.stringify(out.protocolWarnings));
});

// The agent never answers set_config_option, so only the cancel can end setup.
test("a cancel before the prompt ends the delegation without waiting on the setup call in flight", async () => {
  let client;
  const started = Date.now();
  const out = await runDelegate({
    spec: "task", workspace: process.cwd(), handshakeMs: 10000,
    clientFactory: (opts) => (client = new AcpClient({
      ...opts,
      spawnSpec: { command: process.execPath, args: [fileURLToPath(new URL("./fixtures/session-then-hang-stub.js", import.meta.url))], options: { shell: false } },
    })),
    onSessionReady: (sid) => { setTimeout(() => client.cancel(sid), 200); },
  });
  assert.equal(out.stopReason, "cancelled");
  assert.equal(out.result, "");
  assert.ok(Date.now() - started < 5000, `the delegation returned ${Date.now() - started} ms in`);
});

// The stub sends a frame as runDelegate reads the image attachment, before the prompt goes out.
test("a frame the agent sends while attachments are read stays out of the result", async () => {
  const image = path.join(tmpdir(), `cdm-chatter-${process.pid}-${Date.now()}.png`);
  writeFileSync(image, Buffer.alloc(64));
  try {
    const out = await runDelegate({
      spec: "task", workspace: process.cwd(), contextFiles: [image],
      clientFactory: () => {
        const client = stubClient("sess-chatter");
        Object.defineProperty(client, "agentCapabilities", {
          get: () => {
            client.emit("update", { update: msgChunk("setup chatter") });
            return { promptCapabilities: { image: true } };
          },
        });
        client.prompt = async () => {
          client.emit("update", { update: msgChunk("done") });
          return { stopReason: "end_turn" };
        };
        return client;
      },
    });
    assert.equal(out.result, "done");
  } finally {
    unlinkSync(image);
  }
});

test("the delegation returns only once the agent has exited", async () => {
  let client;
  let stops = 0;
  const out = await runDelegate({
    spec: "task", workspace: process.cwd(),
    clientFactory: (opts) => {
      client = fakeFactory(opts);
      const stop = client.stop.bind(client);
      client.stop = (o) => { stops++; return stop(o); };
      return client;
    },
  });
  assert.equal(out.result, "done");
  assert.equal(isChildAlive(client.child), false);
  assert.equal(stops, 1, "a seen exit needs no second stop");
});

test("an agent the stop could not confirm exited is reported", async () => {
  let stops = 0;
  let stopsAtTurnEnd;
  const factory = (prompt) => () => {
    const client = stubClient("sess-stuck");
    client.prompt = () => prompt(client);
    client.stop = async () => { stops++; return false; };
    client.child = { pid: 4242 };
    return client;
  };
  const out = await runDelegate({
    spec: "task", workspace: process.cwd(),
    onTurnEnd: () => { stopsAtTurnEnd = stops; },
    clientFactory: factory(async (client) => {
      client.emit("update", { update: msgChunk("ok") });
      return { stopReason: "end_turn" };
    }),
  });
  assert.equal(stopsAtTurnEnd, 0, "the turn ends before its agent is stopped");
  assert.equal(stops, 1, "the agent is stopped once");
  assert.ok(out.protocolWarnings?.some((w) => /\(pid 4242\) but could not confirm that it and its processes exited/.test(w)), JSON.stringify(out.protocolWarnings));
  await assert.rejects(runDelegate({
    spec: "task", workspace: process.cwd(),
    clientFactory: factory(async () => { throw Object.assign(new Error("boom"), { code: -32603 }); }),
  }), /could not confirm that it and its processes exited/);
});

// One case per note: the exit note (thrown before the session, the stop sees no exit), the resume
// hint (thrown once the session is open), and the reason a JSON-RPC code gives.
test("every note the bridge adds reaches the caller, whatever the agent's side threw", async () => {
  const cases = [
    { at: "start", thrown: Object.freeze(Object.assign(new Error("boom"), { reason: "spawn-failed" })), exited: false, reason: "spawn-failed", notes: ["boom", "could not confirm that it and its processes exited"] },
    { at: "prompt", thrown: Object.freeze(new Error("boom")), notes: ["boom", "Resume with resumeSessionId sess-frozen"] },
    { at: "prompt", thrown: "a bare string", notes: ["a bare string", "Resume with resumeSessionId sess-frozen"] },
    { at: "setMode", thrown: Object.freeze(Object.assign(new Error("Invalid params"), { code: -32602 })), reason: "agent-error", code: -32602, notes: ["Invalid params", "Resume with resumeSessionId sess-frozen"] },
    { at: "setMode", thrown: Object.assign(new Error("Internal error"), { code: -32603, reason: "" }), reason: "agent-error", code: -32603, notes: ["Internal error"] },
  ];
  for (const { at, thrown, exited = true, reason, code, notes } of cases) {
    await assert.rejects(
      () => runDelegate({
        spec: "task", workspace: process.cwd(),
        clientFactory: () => {
          const client = stubClient("sess-frozen");
          client[at] = async () => { throw thrown; };
          client.stop = async () => exited;
          return client;
        },
      }),
      (err) => {
        assert.equal(err.reason, reason, `${at}: ${err?.message}`);
        assert.equal(err.code, code);
        assert.equal(err.cause, thrown);
        for (const note of notes) assert.ok(err.message.includes(note), `${at}: "${note}" missing from: ${err.message}`);
        return true;
      }
    );
  }
});

test("runDelegate turns the agent's subagents off in every mode", async () => {
  const envOf = async (mode) => {
    let env;
    await runDelegate({
      spec: "task", mode, workspace: process.cwd(),
      clientFactory: (opts) => { env = opts.agentEnv; return stubClient("sess-env"); },
    });
    return env;
  };
  assert.deepEqual(await envOf("plan"), { GROK_SUBAGENTS: "0" });
  assert.deepEqual(await envOf("ask"), { GROK_SUBAGENTS: "0" });
  assert.deepEqual(await envOf("agent"), { GROK_SUBAGENTS: "0" });
});
