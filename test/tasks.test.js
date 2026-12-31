import { test } from "node:test";
import assert from "node:assert/strict";
import { createTaskStore, runAsTask } from "../src/tasks.js";

const HOUR = 60 * 60 * 1000;

function clockedStore(opts) {
  let t = Date.parse("2026-11-23T00:00:00Z");
  const store = createTaskStore({ now: () => t, ...opts });
  return { store, advance: (ms) => { t += ms; } };
}

test("a task's session is still found by its id once the task itself is dropped", () => {
  const { store, advance } = clockedStore();
  const task = store.create();
  task.sessionId = "sess-first";
  store.add(task);
  store.finish(task, { result: {} });
  assert.equal(store.sessionOf(task.taskId), "sess-first");
  advance(HOUR + 1);
  assert.equal(store.get(task.taskId), undefined);
  assert.equal(store.sessionOf(task.taskId), "sess-first");
  assert.equal(store.sessionOf("not-a-task"), undefined);
  assert.equal(store.sessionOf(undefined), undefined);
});

test("a finished task is kept for an hour after it ends and a working one is never dropped", () => {
  const { store, advance } = clockedStore();
  const working = store.create();
  const done = store.create();
  store.add(working);
  store.add(done);
  advance(5 * HOUR);
  store.finish(done, { result: { content: [] } });
  advance(HOUR);
  assert.equal(store.get(done.taskId)?.status, "completed");
  advance(1);
  assert.equal(store.get(done.taskId), undefined);
  advance(100 * HOUR);
  assert.equal(store.get(working.taskId)?.status, "working");
});

test("a task's ttlMs is null while it works and counts from its creation once it ends", () => {
  const { store, advance } = clockedStore();
  const task = store.create();
  store.add(task);
  assert.equal(store.view(task).ttlMs, null);
  advance(90_000);
  store.finish(task, { result: {} });
  assert.equal(store.view(task).ttlMs, 90_000 + HOUR);
});

test("pollIntervalMs is 3 s for a task's first minute and 10 s after", () => {
  const { store, advance } = clockedStore();
  const task = store.create();
  store.add(task);
  assert.equal(store.view(task).pollIntervalMs, 3000);
  advance(59_999);
  assert.equal(store.view(task).pollIntervalMs, 3000);
  advance(1);
  assert.equal(store.view(task).pollIntervalMs, 10000);
});

test("a failed task carries an internal error and a cancelled one keeps its status when the run ends", () => {
  const { store } = clockedStore();
  const failed = store.create();
  store.add(failed);
  store.finish(failed, { error: new Error("boom") });
  assert.deepEqual(store.view(failed).error, { code: -32603, message: "boom" });
  const cancelled = store.create();
  cancelled.sessionId = "sess-x";
  store.add(cancelled);
  store.cancel(cancelled);
  assert.equal(cancelled.ac.signal.aborted, true);
  store.finish(cancelled, { result: { content: [] } });
  const view = store.view(cancelled);
  assert.equal(view.status, "cancelled");
  assert.equal(view.result, undefined);
  assert.equal(view.statusMessage, "cancelled; resume with resumeSessionId sess-x");
});

test("a task lets go of its run's client once the run ends, however it ended", async () => {
  const store = createTaskStore();
  const ends = { completed: async () => ({ content: [] }), failed: async () => { throw new Error("boom"); }, cancelled: async (task) => { store.cancel(task); return { content: [] }; } };
  for (const [status, end] of Object.entries(ends)) {
    let endRun = () => {};
    const answer = await runAsTask({
      store,
      run: async ({ onPromptSent }) => { onPromptSent("sess-x", { client: {} }); await new Promise((resolve) => { endRun = resolve; }); return end(store.get(answer.taskId)); },
    });
    const task = store.get(answer.taskId);
    assert.ok(task.handle, "the running task needs it");
    endRun();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(task.status, status);
    assert.equal(task.handle, undefined);
    assert.equal(store.sessionOf(task.taskId), "sess-x");
  }
});

test("a completed task's result is marked complete, as the tools/call result it stands for", () => {
  const { store } = clockedStore();
  const task = store.create();
  store.add(task);
  store.finish(task, { result: { content: [{ type: "text", text: "done" }] } });
  assert.deepEqual(store.view(task).result, { content: [{ type: "text", text: "done" }], resultType: "complete" });
});

test("a finished task drops its last progress line, and a failed one says why", () => {
  const { store } = clockedStore();
  const done = store.create();
  const failed = store.create();
  for (const task of [done, failed]) {
    store.add(task);
    task.statusMessage = "running: npm test";
  }
  store.finish(done, { result: { content: [] } });
  store.finish(failed, { error: new Error("boom") });
  assert.equal(store.view(done).statusMessage, undefined);
  assert.equal(store.view(failed).statusMessage, "boom");
});

test("a cancelled task names a resume that fell back, not the run's error", async () => {
  const store = createTaskStore();
  const fellBack = "the agent has no session sess-old, so a fresh session was opened without that earlier work.";
  let end;
  const answer = await runAsTask({
    run: ({ onPromptSent }) => {
      onPromptSent("sess-new", undefined, fellBack);
      return new Promise((resolve) => { end = resolve; });
    },
    store,
  });
  const task = store.get(answer.taskId);
  store.cancel(task);
  assert.equal(task.statusMessage, `cancelled; resume with resumeSessionId sess-new. Note: ${fellBack}`);
  end({ isError: true, content: [{ type: "text", text: "delegate failed [aborted]: delegation aborted by MCP host." }] });
  await new Promise((r) => setImmediate(r));
  assert.equal(store.view(task).statusMessage, `cancelled; resume with resumeSessionId sess-new. Note: ${fellBack}`);
});

const approval = (action) => ({ action, form: `Grok asks for approval:\n\n${action}` });

test("an approval parks the task in input_required with one form per request, answered by key", async () => {
  const { store } = clockedStore();
  const task = store.create();
  store.add(task);
  const first = store.ask(task, approval("rm -rf build"));
  const second = store.ask(task, approval("Write `.claude/settings.local.json`"));
  const view = store.view(task);
  assert.equal(view.status, "input_required");
  const [k1, k2] = Object.keys(view.inputRequests);
  assert.match(view.inputRequests[k1].params.message, /rm -rf build/);
  // Accepting the form is the approval.
  store.answer(task, { [k2]: { action: "accept" }, unknown: { action: "accept" } });
  assert.equal(await second, "allow");
  assert.match(store.view(task).statusMessage, /rm -rf build/);
  assert.equal(store.view(task).status, "input_required");
  assert.deepEqual(Object.keys(store.view(task).inputRequests), [k1]);
  // Anything but accept refuses.
  store.answer(task, { [k1]: { action: "cancel" } });
  assert.equal(await first, "declined");
  assert.equal(store.view(task).status, "working");
  assert.equal(store.view(task).inputRequests, undefined);
  assert.equal(store.view(task).statusMessage, undefined);
});

test("an approval nobody answers is refused after its wait", async () => {
  const { store } = clockedStore({ askTimeoutMs: 20 });
  const timedOut = store.create();
  store.add(timedOut);
  // The wait's timer is unref'd, so something else has to keep the event loop alive.
  const hold = setInterval(() => {}, 1000);
  try {
    const asked = Date.now();
    const pending = store.ask(timedOut, approval("a"));
    assert.equal(timedOut.status, "input_required");
    assert.equal(await pending, "unanswered");
    assert.ok(Date.now() - asked >= 15);
  } finally {
    clearInterval(hold);
  }
  assert.equal(timedOut.status, "working");
});

test("a cancel or the run's end refuses an open approval at once", async () => {
  const { store } = clockedStore();
  const cancelled = store.create();
  store.add(cancelled);
  const pending = store.ask(cancelled, approval("b"));
  store.cancel(cancelled);
  assert.equal(await pending, "unanswered");
  assert.equal(cancelled.status, "cancelled");
  assert.equal(await store.ask(cancelled, approval("c")), "unanswered");
  const ended = store.create();
  store.add(ended);
  const waiting = store.ask(ended, approval("d"));
  store.finish(ended, { error: new Error("hard cap") });
  assert.equal(await waiting, "unanswered");
  assert.equal(ended.status, "failed");
});

test("a run that fails before its prompt is sent rejects runAsTask instead of creating a task", async () => {
  const store = createTaskStore();
  await assert.rejects(runAsTask({ run: async () => { throw new Error("setup failed"); }, store }), /setup failed/);
});

test("a run that throws after its prompt is sent leaves the task failed with an internal error", async () => {
  const store = createTaskStore();
  let fail;
  const answer = await runAsTask({
    run: ({ onPromptSent }) => { onPromptSent("sess-x"); return new Promise((_, reject) => { fail = reject; }); },
    store,
  });
  assert.equal(answer.resultType, "task");
  fail(new Error("boom"));
  await new Promise((r) => setImmediate(r));
  const view = store.view(store.get(answer.taskId));
  assert.equal(view.status, "failed");
  assert.deepEqual(view.error, { code: -32603, message: "boom" });
});

test("the request's cancellation no longer reaches a run once its task is answered", async () => {
  const store = createTaskStore();
  const request = new AbortController();
  let runSignal;
  const answer = await runAsTask({
    run: ({ signal, onPromptSent }) => { runSignal = signal; onPromptSent("sess-x"); return new Promise(() => {}); },
    signal: request.signal,
    store,
  });
  request.abort();
  assert.equal(runSignal.aborted, false);
  assert.equal(store.get(answer.taskId)?.status, "working");
});

test("a request cancelled as its prompt goes out gets the run's own result, not a task", async () => {
  const store = createTaskStore();
  const request = new AbortController();
  const answer = await runAsTask({
    run: async ({ signal, onPromptSent }) => {
      request.abort();
      onPromptSent("sess-x");
      await new Promise((r) => setTimeout(r, 20));
      return { content: [{ type: "text", text: `aborted: ${signal.aborted}` }] };
    },
    signal: request.signal,
    store,
  });
  assert.equal(answer.resultType, undefined);
  assert.equal(answer.content[0].text, "aborted: true");
});
