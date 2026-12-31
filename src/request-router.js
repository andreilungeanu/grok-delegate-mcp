/** @typedef {"auto" | "always"} Approvals */
// action is one line for a status or a warning; form is what a person decides on.
/** @typedef {{ toolCallId?: string, action: string, form: string }} Approval */
/** @typedef {"allow" | "declined" | "unanswered" | "no-form" | "cancelled"} Answer */
// Asks a person, until the signal says the turn is over.
/** @typedef {(approval: Approval, turnOver: AbortSignal) => Promise<Answer>} AskPermission */

// Both ends stay: the part that matters can be the last command of a long script.
/** @param {string} text @param {number} max @param {(missing: number) => string} gap */
function clip(text, max, gap) {
  return text.length <= max ? text : text.slice(0, max / 2) + gap(text.length - max) + text.slice(-max / 2);
}

// Grok Build's title is "Write `<path>`" or "Execute `<command>`"; rawInput holds the command or the
// new content, and _meta why it asks (measured). All of it is the agent's text: shown, never acted on.
/** @param {any} params @param {string} [workspace] @returns {Approval} */
export function describeApproval(params, workspace) {
  const { toolCallId, title, rawInput } = params?.toolCall ?? {};
  const action = clip(String(title || "a tool call").replace(/\s+/g, " ").trim(), 200, () => " [...] ");
  const input = Object.entries(rawInput && typeof rawInput === "object" ? rawInput : {})
    .filter(([key, value]) => key !== "variant" && key !== "description" && value !== false && value != null)
    // The action line holds a short command or path whole.
    .filter(([, value]) => !action.includes(`\`${value}\``))
    .map(([key, value]) => { const text = typeof value === "string" ? value : JSON.stringify(value); return key === "command" ? text : `${key}: ${text}`; })
    .join("\n").trimEnd();
  const reason = params?._meta?.autoReview?.explanation ?? params?._meta?.description;
  // What and why come first: Claude Code shows three lines of a form and folds the rest (measured).
  const lines = [`Grok asks for approval${workspace ? ` in ${workspace}` : ""}:`, action];
  if (typeof reason === "string" && reason) lines.push(`Why it asks: ${reason.replace(/^Note: /, "")}`);
  if (input) lines.push("", clip(input, 4000, (missing) => `\n[... ${missing} characters not shown ...]\n`));
  return { toolCallId, action, form: lines.join("\n") };
}

// Sent with a refusal, it keeps the turn going: a refused write otherwise ends it (measured, 2.0.31).
const REFUSAL_NOTE = {
  declined: "The user declined this.",
  unanswered: "The user did not answer in time.",
  "no-form": "Nobody can approve this here.",
};
const CARRY_ON = "Leave it undone, do not get the same effect another way, and carry on with the rest. Say at the end what was left out.";

/**
 * @param {{
 *   respond: (id: any, result: any) => void,
 *   respondError: (id: any, code: number, message: string) => void,
 *   onPlanHandoff?: (planContent: any) => void,
 *   onQuestions?: (questions: any, toolCallId?: any) => void,
 *   approvals?: Approvals,
 *   askPermission?: AskPermission,
 *   onAnswer?: (approval: Approval, answer: Answer) => void,
 *   turnOver?: AbortSignal,
 *   workspace?: string,
 * }} deps
 */
export function createRequestRouter({ respond, respondError, onPlanHandoff, onQuestions, approvals = "auto", askPermission, onAnswer, turnOver, workspace }) {
  return async function handle(id, method, params) {
    try {
      if (method === "session/request_permission") {
        const opts = params?.options || [];
        let pick, note;
        if (approvals === "auto") {
          const approval = describeApproval(params, workspace);
          const given = askPermission ? await askPermission(approval, turnOver) : "no-form";
          const answer = turnOver?.aborted ? "cancelled" : given;
          // ACP has every request still open at a cancel answered `cancelled`, which is what no pick sends.
          if (answer !== "cancelled") {
            // Once, either way: no standing rule.
            pick = opts.find((o) => o.kind === (answer === "allow" ? "allow_once" : "reject_once"));
            if (answer !== "allow") note = { followup_message: `${REFUSAL_NOTE[answer]} ${CARRY_ON}` };
          }
          onAnswer?.(approval, answer);
        } else {
          // Allow kinds only: opts[0] can be a reject option, and selecting it silently denies.
          pick = opts.find((o) => o.kind === "allow_always") || opts.find((o) => o.kind === "allow_once");
        }
        // With no such option there is nothing to select; cancelled is the valid ACP answer.
        if (!pick?.optionId) return respond(id, { outcome: { outcome: "cancelled" } });
        return respond(id, { outcome: { outcome: "selected", optionId: pick.optionId }, ...(note ? { _meta: note } : {}) });
      }
      if (method === "_x.ai/exit_plan_mode") {
        onPlanHandoff?.(params?.planContent);
        // Grok Build 2.0.6 keeps the plan and ends the turn on an error reply; a result without an
        // approval reads as a request to revise, and the agent asks again (measured with {}).
        return respondError(id, -32601, "The bridge does not approve a plan exit; the plan is kept.");
      }
      if (method === "_x.ai/ask_user_question") {
        onQuestions?.(params?.questions, params?.toolCallId);
        // Grok Build 2.0.6 ends the turn on this reply and waits for the user, where a refusal or
        // `cancelled` sends it on with an assumption of its own (measured). A resume answers.
        return respond(id, { outcome: "chat_about_this", partial_answers: {} });
      }
      return respondError(id, -32601, `Unhandled method: ${method}`);
    } catch (err) {
      // -32603, not -32000: ACP reserves -32000 for auth_required, which sends the agent to log in.
      if (id != null) return respondError(id, -32603, `Router error: ${err?.message || err}`);
    }
  };
}
