import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequestRouter, describeApproval } from "../src/request-router.js";

function harness({ onPlanHandoff, onQuestions, approvals, askPermission } = {}) {
  const responses = [];
  const router = createRequestRouter({
    respond: (id, result) => responses.push({ id, result }),
    respondError: (id, code, message) => responses.push({ id, error: { code, message } }),
    onPlanHandoff,
    onQuestions,
    approvals,
    askPermission,
  });
  return { router, responses };
}

const PUSH = {
  toolCall: { kind: "execute", title: "Execute `git push origin main`", rawInput: { variant: "Bash", command: "git push origin main", description: "Push main", is_background: false } },
  options: [{ optionId: "always-allow", kind: "allow_always" }, { optionId: "allow-once", kind: "allow_once" }, { optionId: "reject-once", kind: "reject_once" }, { optionId: "reject-always", kind: "reject_always" }],
  _meta: { autoReview: { outcome: "blocked", explanation: "Pushing to main needs explicit authorization." } },
};

test("a person's answer picks the one-time allow or reject, and a refusal tells Grok to carry on", async () => {
  for (const [answer, optionId, note] of [["allow", "allow-once"], ["declined", "reject-once", /declined.*carry on/], ["unanswered", "reject-once", /did not answer in time.*carry on/]]) {
    const { router, responses } = harness({ askPermission: async () => answer });
    await router(21, "session/request_permission", PUSH);
    const [{ result }] = responses;
    assert.deepEqual(result.outcome, { outcome: "selected", optionId });
    if (note) assert.match(result._meta.followup_message, note);
    else assert.equal(result._meta, undefined);
  }
});

test("with nobody to ask, a request is refused and Grok carries on", async () => {
  const { router, responses } = harness();
  await router(23, "session/request_permission", PUSH);
  assert.equal(responses[0].result.outcome.optionId, "reject-once");
  assert.match(responses[0].result._meta.followup_message, /Nobody can approve this here/);
});

test("an approval form shows the whole command, the folder and why Grok asks", () => {
  const { action, form } = describeApproval(PUSH, "D:\\proj");
  assert.equal(action, "Execute `git push origin main`");
  assert.equal(form, "Grok asks for approval in D:\\proj:\nExecute `git push origin main`\nWhy it asks: Pushing to main needs explicit authorization.");
});

// rawInput and _meta as grok 2.0.31 sends them for a protected file.
test("an approval form shows what a write or an edit would put in the file", () => {
  const _meta = { kind: "claude_settings", description: "Note: This edit can install hooks." };
  const write = describeApproval({ toolCall: { title: "Write `s.json`", rawInput: { variant: "Write", file_path: "s.json", content: "{\"hooks\":{}}" } }, _meta });
  // Claude Code shows the first three lines and folds the rest.
  assert.equal(write.form, 'Grok asks for approval:\nWrite `s.json`\nWhy it asks: This edit can install hooks.\n\ncontent: {"hooks":{}}');
  const edit = describeApproval({ toolCall: { title: "Edit `s.json`", rawInput: { variant: "SearchReplace", file_path: "s.json", old_string: "a", new_string: "b", replace_all: false } }, _meta });
  assert.match(edit.form, /old_string: a\nnew_string: b$/);
});

test("a long command keeps both ends, in the form with a count of what is missing", () => {
  const command = `echo start; ${"x".repeat(5000)}; rm -rf /important`;
  const { action, form } = describeApproval({ toolCall: { title: `Execute \`${command}\``, rawInput: { command } } });
  assert.match(action, /^Execute `echo start.* \[\.\.\.\] .*rm -rf \/important`$/);
  assert.ok(action.length < 220);
  const shown = form.split("\n\n")[1];
  assert.match(shown, /^echo start/);
  assert.match(shown, new RegExp(`\\[\\.\\.\\. ${command.length - 4000} characters not shown \\.\\.\\.\\]`));
  assert.match(shown, /rm -rf \/important$/);
});

test("request_permission without a one-time reject is cancelled, never an allow", async () => {
  const { router, responses } = harness();
  await router(22, "session/request_permission", { options: [{ optionId: "allow-always", kind: "allow_always" }] });
  assert.deepEqual(responses, [{ id: 22, result: { outcome: { outcome: "cancelled" } } }]);
});

test("with approvals always request_permission auto-selects allow_always", async () => {
  const { router, responses } = harness({ approvals: "always" });
  await router(5, "session/request_permission", {
    options: [
      { optionId: "allow-once", kind: "allow_once" },
      { optionId: "allow-always", kind: "allow_always" },
      { optionId: "reject-once", kind: "reject_once" },
    ],
  });
  assert.deepEqual(responses[0], { id: 5, result: { outcome: { outcome: "selected", optionId: "allow-always" } } });
});

test("with approvals always request_permission falls back to allow_once when no allow_always is offered", async () => {
  const { router, responses } = harness({ approvals: "always" });
  await router(6, "session/request_permission", {
    options: [
      { optionId: "reject-always", kind: "reject_always" },
      { optionId: "allow-once", kind: "allow_once" },
    ],
  });
  assert.deepEqual(responses[0], { id: 6, result: { outcome: { outcome: "selected", optionId: "allow-once" } } });
});

test("with approvals always request_permission with no options answers cancelled, not a selection without an id", async () => {
  const { router, responses } = harness({ approvals: "always" });
  await router(7, "session/request_permission", { options: [] });
  assert.deepEqual(responses[0], { id: 7, result: { outcome: { outcome: "cancelled" } } });
});

// Selecting opts[0] there would return a reject id as a `selected` outcome.
test("with approvals always request_permission with only reject options answers cancelled, never selects a reject", async () => {
  const { router, responses } = harness({ approvals: "always" });
  await router(14, "session/request_permission", {
    options: [
      { optionId: "reject-once", kind: "reject_once" },
      { optionId: "reject-always", kind: "reject_always" },
    ],
  });
  assert.deepEqual(responses[0], { id: 14, result: { outcome: { outcome: "cancelled" } } });
});

test("exit_plan_mode hands the plan to onPlanHandoff and is refused", async () => {
  const seen = [];
  const { router, responses } = harness({ onPlanHandoff: (content) => seen.push(content) });
  await router(0, "_x.ai/exit_plan_mode", { sessionId: "s", toolCallId: "t", planContent: "# Plan" });
  assert.deepEqual(seen, ["# Plan"]);
  assert.equal(responses.length, 1);
  assert.equal(responses[0].id, 0);
  assert.equal(responses[0].error.code, -32601);
});

test("ask_user_question hands the questions to onQuestions and is answered as the user wanting to discuss them", async () => {
  const seen = [];
  const questions = [{ id: "q1", question: "Which?", options: [{ id: "a", label: "A" }] }];
  const { router, responses } = harness({ onQuestions: (q) => seen.push(q) });
  await router(1, "_x.ai/ask_user_question", { sessionId: "s", toolCallId: "t", questions, mode: "plan" });
  assert.deepEqual(seen, [questions]);
  assert.equal(responses.length, 1);
  assert.deepEqual(responses[0].result, { outcome: "chat_about_this", partial_answers: {} });
});

test("unknown method fails safe with an error, never hangs", async () => {
  const { router, responses } = harness();
  await router(8, "_x.ai/some_future_method", { weird: true });
  assert.equal(responses[0].id, 8);
  assert.equal(responses[0].error.code, -32601);
});

// ACP assigns -32000 to auth_required, which would send the agent to log in over a bridge bug.
test("catch path: a thrown handler error returns -32603, not ACP's -32000 auth_required", async () => {
  const { router, responses } = harness({ onPlanHandoff: () => { throw new Error("boom"); } });
  await router(13, "_x.ai/exit_plan_mode", { planContent: "# Plan" });
  assert.equal(responses[0].error.code, -32603);
});
