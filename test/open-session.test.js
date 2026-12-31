import { test } from "node:test";
import assert from "node:assert/strict";
import process from "node:process";
import path from "node:path";
import { tmpdir } from "node:os";
import {
  runDelegate, stubClient, fakeFactory, rpcError, modelListFactory,
} from "./fixtures/delegate-helpers.js";

// session/new reports the model the session opened on; onSetModel gets each id selected through
// the model option, or through set_model when noModelOption makes the agent refuse that option.
function openedOnFactory(sessionId, currentModelId, availableIds, onSetModel, noModelOption = false) {
  return () => {
    const client = stubClient(sessionId);
    client.newSession = async () => {
      client.sessionModels = { currentModelId, availableModels: availableIds.map((modelId) => ({ modelId })) };
      return { sessionId };
    };
    client.setConfigOption = async (_sid, configId, value) => {
      if (noModelOption) throw rpcError(-32602, `Invalid params: unknown config option: ${configId}`);
      if (configId === "model") onSetModel(value);
      return {};
    };
    client.setModel = async (_sid, modelId) => { onSetModel(`set_model ${modelId}`); };
    return client;
  };
}

test("runDelegate picks only the standard tier when the session already opened on that model", async () => {
  const ids = [];
  await runDelegate({
    spec: "task", model: "composer-2.5", workspace: process.cwd(),
    clientFactory: openedOnFactory("sess-same", "composer-2.5", ["composer-2.5", "claude-sonnet-5"], (id) => ids.push(id)),
  });
  assert.deepEqual(ids, ["composer-2.5[fast=false]"]);
});

test("runDelegate selects the model in one call when the session opened on a different one", async () => {
  const ids = [];
  await runDelegate({
    spec: "task", model: "claude-sonnet-5", workspace: process.cwd(),
    clientFactory: openedOnFactory("sess-diff", "composer-2.5", ["composer-2.5", "claude-sonnet-5"], (id) => ids.push(id)),
  });
  assert.deepEqual(ids, ["claude-sonnet-5[fast=false]"]);
});

test("runDelegate selects the model through set_model on an agent without session/set_config_option", async () => {
  const ids = [];
  await runDelegate({
    spec: "task", model: "claude-sonnet-5", workspace: process.cwd(),
    clientFactory: () => {
      const client = openedOnFactory("sess-old", "composer-2.5", ["composer-2.5", "claude-sonnet-5"], (id) => ids.push(id))();
      client.setConfigOption = async () => { throw rpcError(-32601, "Method not found: session/set_config_option"); };
      return client;
    },
  });
  assert.deepEqual(ids, ["set_model claude-sonnet-5[fast=false]"]);
});

test("runDelegate selects the model through set_model on an agent without a model option", async () => {
  const ids = [];
  await runDelegate({
    spec: "task", model: "claude-sonnet-5", workspace: process.cwd(),
    clientFactory: openedOnFactory("sess-plain", "composer-2.5", ["composer-2.5", "claude-sonnet-5"], (id) => ids.push(id), true),
  });
  assert.deepEqual(ids, ["set_model claude-sonnet-5[fast=false]"]);
});

test("runDelegate propagates a set_config_option failure that is not an unknown option", async () => {
  await assert.rejects(
    runDelegate({
      spec: "task", model: "composer-2.5", effort: "high", workspace: process.cwd(),
      clientFactory: () => {
        const client = stubClient("sess-cfg");
        client.setConfigOption = async () => { throw rpcError(-32603, "Internal error"); };
        return client;
      },
    }),
    (err) => err.reason === "agent-error" && /Internal error/.test(err.message)
  );
});

// Measured on gpt-5.4: reasoning accepts none|low|medium|high|extra-high, context 272k|1m.
// effort resolves against the list the reply echoes. noOptions models a reply carrying no list.
const vals = (...v) => v.map((value) => ({ value }));
const GPT_OPTIONS = [
  { id: "model", currentValue: "gpt-5.4" },
  { id: "reasoning", options: vals("none", "low", "medium", "high", "extra-high") },
  { id: "context", options: vals("272k", "1m") },
  { id: "fast", options: vals("true", "false") },
];
const GROK_OPTIONS = [
  { id: "model", currentValue: "grok-4.5" },
  { id: "effort", options: vals("low", "medium", "high") },
  { id: "fast", options: vals("true", "false") },
];
const GROK_46_OPTIONS = [
  { id: "model", currentValue: "grok-4.6" },
  { id: "effort", options: vals("low", "medium", "high", "xhigh") },
  { id: "fast", options: vals("true", "false") },
];
// Claude declares both at once: a boolean toggle and a level.
const CLAUDE_OPTIONS = [
  { id: "model", currentValue: "claude-sonnet-5" },
  { id: "thinking", options: vals("true", "false") },
  { id: "effort", options: vals("low", "medium", "high") },
];
// claude-haiku-4-5 declares only thinking.
const HAIKU_OPTIONS = [
  { id: "model", currentValue: "claude-haiku-4-5" },
  { id: "thinking", options: vals("true", "false") },
];
// Captured from grok-4.7: the id, name, category and values its effort option reported.
const GROK_47_OPTIONS = [
  { id: "model", currentValue: "grok-4.7" },
  {
    id: "reasoning_effort", name: "Effort", category: "thought_level", currentValue: "high",
    options: vals("low", "medium", "high", "xhigh"),
  },
  { id: "fast", options: vals("true", "false") },
];

function configFactory({ onSet, onPrompt, refuse = [], refusal = "Unknown model config option", invalid = [], options = GPT_OPTIONS, noOptions = false, opensWith }) {
  return () => {
    const client = stubClient("sess-cfg");
    if (opensWith) {
      client.newSession = async () => {
        client.sessionModels = { currentModelId: "composer-2.5", availableModels: [{ modelId: "composer-2.5" }] };
        client.configOptions = opensWith;
        return { sessionId: "sess-cfg" };
      };
    }
    client.setConfigOption = async (_sid, configId, value) => {
      if (refuse.includes(configId)) throw rpcError(-32602, `Invalid params: ${refusal}: ${configId}`);
      if (invalid.includes(configId)) throw rpcError(-32602, `Invalid params: Invalid value for ${configId}: ${value}`);
      onSet?.(configId, value);
      return noOptions ? undefined : { configOptions: options };
    };
    client.prompt = async () => {
      onPrompt?.();
      return { stopReason: "end_turn" };
    };
    return client;
  };
}

test("runDelegate asks the model for its options, then sends the effort the caller names", async () => {
  const seen = [];
  await runDelegate({
    spec: "task", model: "gpt-5.4", effort: "high",
    workspace: process.cwd(), clientFactory: configFactory({ onSet: (id, v) => seen.push([id, v]) }),
  });
  assert.deepEqual(seen, [["model", "gpt-5.4"], ["model", "gpt-5.4[fast=false]"], ["reasoning", "high"]]);
});

test("runDelegate writes no option when the caller omits them, and only re-reads the model's list", async () => {
  const seen = [];
  await runDelegate({
    spec: "task", model: "composer-2.5", workspace: process.cwd(),
    clientFactory: configFactory({
      onSet: (id) => seen.push(id),
      opensWith: GROK_47_OPTIONS,
    }),
  });
  assert.deepEqual(seen, ["model"]);
});

// Each way a model can advertise its effort option, and the id the value goes out under.
for (const [label, model, effort, options, id] of [
  ["the id grok declares", "grok-4.5", "high", GROK_OPTIONS, "effort"],
  ["the id grok declares, at xhigh", "grok-4.6", "xhigh", GROK_46_OPTIONS, "effort"],
  ["gpt's reasoning id, at extra-high", "gpt-5.4", "extra-high", undefined, "reasoning"],
  ["grok-4.7's reasoning_effort id", "grok-4.7", "xhigh", GROK_47_OPTIONS, "reasoning_effort"],
  ["the effort id, not a boolean thinking toggle", "claude-sonnet-5", "high", CLAUDE_OPTIONS, "effort"],
  ["a level the bridge has never seen", "future-model", "ultra", [{ id: "model", currentValue: "future-model" }, { id: "thought_level", options: vals("max", "ultra") }], "thought_level"],
  ["an option known by its thought_level category alone", "future-model", "deep", [{ id: "model", currentValue: "future-model" }, { id: "depth", name: "Depth", category: "thought_level", options: vals("shallow", "deep") }], "depth"],
  ["an id it knows, with no category", "future-model", "high", [{ id: "model", currentValue: "future-model" }, { id: "reasoning_effort", name: "Level", options: vals("low", "high") }], "reasoning_effort"],
  ["a name it knows, with no category", "future-model", "high", [{ id: "model", currentValue: "future-model" }, { id: "budget", name: "Effort", options: vals("low", "high") }], "budget"],
]) {
  test(`runDelegate sends effort under ${label}`, async () => {
    const seen = [];
    const out = await runDelegate({
      spec: "task", model, effort, workspace: process.cwd(),
      clientFactory: configFactory({ options, onSet: (cid, v) => seen.push([cid, v]) }),
    });
    assert.deepEqual(seen, [["model", model], ["model", `${model}[fast=false]`], [id, effort]]);
    assert.equal(out.stopReason, undefined);
  });
}

test("runDelegate rejects extra-high for grok before prompting and names exact accepted values", async () => {
  const seen = [];
  let prompts = 0;
  await assert.rejects(
    runDelegate({
      spec: "task", model: "grok-4.6", effort: "extra-high", workspace: process.cwd(),
      clientFactory: configFactory({
        options: GROK_46_OPTIONS,
        onSet: (id, v) => seen.push([id, v]),
        onPrompt: () => { prompts++; },
      }),
    }),
    (err) => {
      assert.equal(err.reason, "invalid-effort");
      assert.match(err.message, /Invalid effort "extra-high" for "grok-4\.6"/);
      assert.match(err.message, /Accepted: \["low","medium","high","xhigh"\]/);
      assert.match(err.message, /Resume with resumeSessionId sess-cfg/);
      return true;
    }
  );
  assert.deepEqual(seen, [["model", "grok-4.6"]], "the rejected value must not reach ACP");
  assert.equal(prompts, 0);
});

test("runDelegate refuses xhigh for gpt, whose top level is extra-high", async () => {
  let prompts = 0;
  await assert.rejects(
    runDelegate({
      spec: "task", model: "gpt-5.4", effort: "xhigh", workspace: process.cwd(),
      clientFactory: configFactory({ onPrompt: () => { prompts++; } }),
    }),
    (err) => {
      assert.equal(err.reason, "invalid-effort");
      assert.match(err.message, /Accepted: \["none","low","medium","high","extra-high"\]/);
      return true;
    }
  );
  assert.equal(prompts, 0);
});

test("runDelegate does not case-fold effort values", async () => {
  await assert.rejects(
    runDelegate({
      spec: "task", model: "gpt-5.4", effort: "EXTRA-HIGH", workspace: process.cwd(),
      clientFactory: configFactory({}),
    }),
    (err) => err.reason === "invalid-effort" && /Invalid effort "EXTRA-HIGH"/.test(err.message)
  );
});

// claude-haiku-4-5 declares only the boolean thinking. Exact true/false still work, while a
// level is rejected locally instead of being guessed or ignored.
test("runDelegate rejects a level for a boolean-only model before prompting", async () => {
  const seen = [];
  let prompts = 0;
  await assert.rejects(
    runDelegate({
      spec: "task", model: "claude-haiku-4-5", effort: "high", workspace: process.cwd(),
      clientFactory: configFactory({
        options: HAIKU_OPTIONS,
        onSet: (id, v) => seen.push([id, v]),
        onPrompt: () => { prompts++; },
      }),
    }),
    (err) => {
      assert.equal(err.reason, "invalid-effort");
      assert.match(err.message, /Accepted: \["true","false"\]/);
      return true;
    }
  );
  assert.deepEqual(seen, [["model", "claude-haiku-4-5"]]);
  assert.equal(prompts, 0);
});

test("runDelegate sends exact boolean effort to a boolean-only thinking option", async () => {
  const seen = [];
  await runDelegate({
    spec: "task", model: "claude-haiku-4-5", effort: "true", workspace: process.cwd(),
    clientFactory: configFactory({
      options: HAIKU_OPTIONS, onSet: (id, v) => seen.push([id, v]),
    }),
  });
  assert.deepEqual(seen, [["model", "claude-haiku-4-5"], ["model", "claude-haiku-4-5[fast=false]"], ["thinking", "true"]]);
});

// Opens on `openedOn` reporting `opensWith`, then answers every set with `options`, the set value
// written into its currentValue as a real reply echoes it. A set named in `bare` succeeds with no
// list; one named in `refuse` is the unknown-option rejection.
function effortReportFactory({ openedOn, opensWith, options, bare = [], refuse = [], onSet }) {
  return () => {
    const client = stubClient("sess-eff");
    let current = options;
    client.newSession = async () => {
      // No model list: validation is not under test, and an empty list skips it.
      client.sessionModels = { currentModelId: openedOn, availableModels: [] };
      client.configOptions = opensWith;
      return { sessionId: "sess-eff" };
    };
    client.setConfigOption = async (_sid, configId, value) => {
      if (refuse.includes(configId)) throw rpcError(-32602, `Invalid params: Unknown model config option: ${configId}`);
      onSet?.(configId, value);
      current = current.map((o) => (o.id === configId ? { ...o, currentValue: String(value) } : o));
      return bare.includes(configId) ? {} : { configOptions: current };
    };
    return client;
  };
}
// The case that misled a host into calling a run "default effort": no effort was sent, and the
// model ran at the level the agent had saved for it.
test("runDelegate reports the saved effort when effort is omitted, as the model selection lists it", async () => {
  const seen = [];
  const out = await runDelegate({
    spec: "task", model: "grok-4.7", workspace: process.cwd(),
    clientFactory: effortReportFactory({
      openedOn: "grok-4.7", opensWith: GROK_47_OPTIONS, options: GROK_47_OPTIONS,
      onSet: (id, v) => seen.push([id, v]),
    }),
  });
  assert.deepEqual(seen, [["model", "grok-4.7[fast=false]"]]);
  assert.deepEqual(out.effectiveEffort, { reasoning_effort: "high" });
});

test("runDelegate reports the effort value the agent echoes after setting it", async () => {
  const seen = [];
  const out = await runDelegate({
    spec: "task", model: "grok-4.7", effort: "xhigh", workspace: process.cwd(),
    clientFactory: effortReportFactory({
      openedOn: "grok-4.7", opensWith: GROK_47_OPTIONS, options: GROK_47_OPTIONS,
      onSet: (id, v) => seen.push([id, v]),
    }),
  });
  assert.deepEqual(seen, [["model", "grok-4.7[fast=false]"], ["reasoning_effort", "xhigh"]]);
  assert.deepEqual(out.effectiveEffort, { reasoning_effort: "xhigh" });
});

// The session opened on high; the effort reply confirmed nothing. Neither the stale high nor the
// requested xhigh is a fact about the turn.
test("runDelegate omits effectiveEffort when the effort reply carries no list", async () => {
  const out = await runDelegate({
    spec: "task", model: "grok-4.7", effort: "xhigh", workspace: process.cwd(),
    clientFactory: effortReportFactory({
      openedOn: "grok-4.7", opensWith: GROK_47_OPTIONS, options: GROK_47_OPTIONS, bare: ["reasoning_effort"],
    }),
  });
  assert.equal(out.effectiveEffort, undefined);
});

test("runDelegate reports the new model's effort after a model switch, not the opening snapshot's", async () => {
  const composer = [
    { id: "model", currentValue: "composer-2.5" },
    { id: "effort", currentValue: "low", options: vals("low", "high") },
  ];
  const seen = [];
  const out = await runDelegate({
    spec: "task", model: "grok-4.7", workspace: process.cwd(),
    clientFactory: effortReportFactory({
      openedOn: "composer-2.5", opensWith: composer, options: GROK_47_OPTIONS, onSet: (id, v) => seen.push([id, v]),
    }),
  });
  assert.deepEqual(seen, [["model", "grok-4.7[fast=false]"]]);
  assert.deepEqual(out.effectiveEffort, { reasoning_effort: "high" }, "composer's low says nothing about grok");
});

// A toggle beside a level: reporting only the level would read "high" for a turn whose thinking
// is off. Only recognized options with a string value are reported.
test("runDelegate reports every recognized effort option with a string value", async () => {
  const options = [
    { id: "model", currentValue: "claude-sonnet-5" },
    { id: "thinking", currentValue: "false", options: vals("true", "false") },
    { id: "effort", currentValue: "high", options: vals("low", "medium", "high") },
    { id: "reasoning", currentValue: 3, options: vals("low") },
    { id: "context", currentValue: "200k", options: vals("200k") },
  ];
  const out = await runDelegate({
    spec: "task", model: "claude-sonnet-5", workspace: process.cwd(),
    clientFactory: effortReportFactory({ openedOn: "claude-sonnet-5", opensWith: options, options }),
  });
  assert.deepEqual(out.effectiveEffort, { thinking: "false", effort: "high" });
});

test("runDelegate fails separately when a model rejects the effort option it advertised", async () => {
  let prompts = 0;
  await assert.rejects(
    runDelegate({
      spec: "task", model: "grok-4.5", effort: "high", workspace: process.cwd(),
      clientFactory: configFactory({
        options: GROK_OPTIONS, refuse: ["effort"], onPrompt: () => { prompts++; },
      }),
    }),
    (err) => {
      assert.equal(err.reason, "effort-options-unavailable");
      assert.match(err.message, /advertised option "effort" but rejected it/);
      return true;
    }
  );
  assert.equal(prompts, 0);
});

test("runDelegate does not require an option list when effort is omitted", async () => {
  let prompts = 0;
  await runDelegate({
    spec: "task", model: "composer-2.5", workspace: process.cwd(),
    clientFactory: configFactory({ noOptions: true, onPrompt: () => { prompts++; } }),
  });
  assert.equal(prompts, 1);
});

test("runDelegate preserves an agent rejection for an advertised exact effort", async () => {
  await assert.rejects(
    runDelegate({
      spec: "task", model: "gpt-5.4", effort: "high",
      workspace: process.cwd(), clientFactory: configFactory({ invalid: ["reasoning"] }),
    }),
    (err) => {
      assert.match(err.message, /Invalid value for reasoning: high/);
      assert.equal(err.reason, "agent-error");
      return true;
    }
  );
});

test("runDelegate reports why a failed resume started a fresh session", async () => {
  const factory = () => {
    const client = stubClient("sess-fresh");
    client.loadSession = async () => { throw rpcError(-32602, "Invalid params: Session old-id not found"); };
    return client;
  };
  const out = await runDelegate({
    spec: "task", resumeSessionId: "old-id", workspace: process.cwd(), clientFactory: factory,
  });
  assert.equal(out.sessionId, "sess-fresh");
  assert.equal(out.resumed, undefined);
  assert.ok(out.protocolWarnings.includes("the agent has no session old-id, so a fresh session was opened without that earlier work."));
});

test("runDelegate starts fresh when Grok Build reports the session's files missing", async () => {
  const factory = () => {
    const client = stubClient("sess-fresh");
    client.loadSession = async () => { throw Object.assign(rpcError(-32603, "Path not found: os error 3"), { dataCode: "FS_NOT_FOUND" }); };
    return client;
  };
  const out = await runDelegate({
    spec: "task", resumeSessionId: "old-id", workspace: process.cwd(), clientFactory: factory,
  });
  assert.equal(out.sessionId, "sess-fresh");
  assert.ok(out.protocolWarnings.some((w) => w.startsWith("the agent has no session old-id,")));
});

// Falling back on *any* load failure ran the task in a fresh session, without the context the
// caller asked for, and reported it as a warning on a successful result.
test("runDelegate fails rather than starting fresh when a resume dies for another reason", async () => {
  let newSessions = 0;
  const factory = () => {
    const client = stubClient("sess-fresh");
    const origNew = client.newSession.bind(client);
    client.newSession = async (cwd) => { newSessions++; return origNew(cwd); };
    // A restore failure: -32603 carrying both "session" and a sentinel word, which a classifier
    // matching wording without the code would read as missing.
    client.loadSession = async () => {
      throw Object.assign(rpcError(-32603, 'Failed to load session "old-id": storage backend not found'), { method: "session/load" });
    };
    return client;
  };
  await assert.rejects(
    () => runDelegate({
      spec: "task", resumeSessionId: "old-id", workspace: process.cwd(), clientFactory: factory,
    }),
    (err) => {
      assert.equal(err.reason, "resume-failed");
      assert.ok(err.message.includes("storage backend not found (session/load JSON-RPC -32603)."), err.message);
      return true;
    }
  );
  assert.equal(newSessions, 0, "a failed resume must not silently spend a fresh session");
});

function trackingFactory(track) {
  return (opts) => {
    const client = fakeFactory(opts);
    const origPrompt = client.prompt.bind(client);
    client.prompt = async (sessionId, text) => {
      track.promptSessionId = sessionId;
      return origPrompt(sessionId, text);
    };
    return client;
  };
}

test("runDelegate resumes a persisted session via session/load", async () => {
  const knownId = "sess-resumed";
  const track = {};
  const out = await runDelegate({
    spec: "continue the task",
    mode: "agent",
    resumeSessionId: knownId,
    workspace: process.cwd(),
    clientFactory: trackingFactory(track),
  });
  assert.equal(out.sessionId, knownId);
  assert.equal(out.resumed, true);
  assert.equal(track.promptSessionId, knownId);
  assert.equal(out.stopReason, undefined);
  assert.equal(out.result, "done");
});

test("runDelegate falls back to a fresh session when session/load fails", async () => {
  const out = await runDelegate({
    spec: "start over",
    mode: "agent",
    resumeSessionId: "unknown",
    workspace: process.cwd(),
    clientFactory: fakeFactory,
  });
  assert.equal(out.resumed, undefined);
  assert.equal(out.sessionId, "sess-1");
  assert.notEqual(out.sessionId, "unknown");
  assert.equal(out.stopReason, undefined);
});

test("runDelegate rejects an unknown model and names the agent's real list", async () => {
  await assert.rejects(
    () => runDelegate({
      spec: "go",
      workspace: process.cwd(),
      model: "gpt-9-imaginary",
      clientFactory: modelListFactory([{ modelId: "composer-2.5" }, { modelId: "claude-opus-4-8" }]),
    }),
    (err) => {
      assert.equal(err.reason, "unknown-model");
      assert.match(err.message, /Unknown model "gpt-9-imaginary"/);
      assert.match(err.message, /composer-2\.5, claude-opus-4-8/);
      return true;
    }
  );
});

test("runDelegate accepts a model the agent advertises", async () => {
  const out = await runDelegate({
    spec: "go",
    workspace: process.cwd(),
    model: "claude-opus-4-8",
    clientFactory: modelListFactory([{ modelId: "composer-2.5" }, { modelId: "claude-opus-4-8" }]),
  });
  assert.equal(out.result, "ok");
});

test("runDelegate skips model validation when the agent advertises no list", async () => {
  const out = await runDelegate({
    spec: "go",
    workspace: process.cwd(),
    model: "anything-goes",
    clientFactory: modelListFactory(undefined),
  });
  assert.equal(out.result, "ok");
});

// A loaded session reports the folder it opened in; sessionCwd is where AcpClient keeps it.
function resumedInFactory(sessionCwd, onPrompt) {
  return () => {
    const client = stubClient("sess-elsewhere");
    client.loadSession = async () => { client.sessionCwd = sessionCwd; };
    client.prompt = async () => {
      onPrompt?.();
      return { stopReason: "end_turn" };
    };
    return client;
  };
}

test("runDelegate refuses a resume the agent opened in a folder that is not the workspace", async () => {
  const other = tmpdir();
  let prompts = 0;
  await assert.rejects(
    () => runDelegate({
      spec: "task", resumeSessionId: "sess-elsewhere", workspace: process.cwd(),
      clientFactory: resumedInFactory(other, () => { prompts++; }),
    }),
    (err) => {
      assert.equal(err.reason, "resume-workspace-mismatch");
      assert.ok(err.message.includes(`session sess-elsewhere belongs to ${other} and opens there, not in ${process.cwd()}.`), err.message);
      assert.ok(err.message.includes(`Resume it with workspace ${other}, or omit resumeSessionId to start fresh in ${process.cwd()}.`), err.message);
      return true;
    }
  );
  assert.equal(prompts, 0);
});

test("runDelegate resumes when the agent reports no folder, or the workspace under another spelling", async () => {
  for (const sessionCwd of [undefined, "", 7, process.cwd() + path.sep]) {
    const out = await runDelegate({
      spec: "task", resumeSessionId: "sess-elsewhere", workspace: process.cwd(),
      clientFactory: resumedInFactory(sessionCwd),
    });
    assert.equal(out.resumed, true);
  }
});
