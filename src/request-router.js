/** @typedef {"always" | "auto"} Approvals */
/** @typedef {{ action: string, why: "declined" | "unanswered" | "no-form" }} Refusal */
// Asks a person to approve the action auto mode names, until the signal says the turn is over.
/** @typedef {(action: string, turnOver: AbortSignal) => Promise<"allow" | "declined" | "unanswered">} AskPermission */

/**
 * @param {{
 *   respond: (id: any, result: any) => void,
 *   respondError: (id: any, code: number, message: string) => void,
 *   onPlanHandoff?: (planContent: any) => void,
 *   onQuestions?: (questions: any, toolCallId?: any) => void,
 *   approvals?: Approvals,
 *   askPermission?: AskPermission,
 *   onRefused?: (refusal: Refusal) => void,
 *   turnOver?: AbortSignal,
 * }} deps
 */
export function createRequestRouter({ respond, respondError, onPlanHandoff, onQuestions, approvals = "always", askPermission, onRefused, turnOver }) {
  return async function handle(id, method, params) {
    try {
      if (method === "session/request_permission") {
        const opts = params?.options || [];
        let pick;
        if (approvals === "auto") {
          // Once, either way: no standing rule. With no person to ask it is refused, and reject_once
          // ends the turn (measured). The title names the action: "Write `<path>`", or a command
          // verbatim. The agent's text, so it is shown, never acted on.
          const action = String(params?.toolCall?.title || "a tool call").slice(0, 1000);
          const answer = askPermission ? await askPermission(action, turnOver) : "no-form";
          // ACP has every request still open at a cancel answered `cancelled`, which is what no pick sends.
          if (!turnOver?.aborted) {
            if (answer !== "allow") onRefused?.({ action, why: answer });
            pick = opts.find((o) => o.kind === (answer === "allow" ? "allow_once" : "reject_once"));
          }
        } else {
          // Allow kinds only: opts[0] can be a reject option, and selecting it silently denies.
          pick = opts.find((o) => o.kind === "allow_always") || opts.find((o) => o.kind === "allow_once");
        }
        // With no such option there is nothing to select; cancelled is the valid ACP answer.
        if (!pick?.optionId) return respond(id, { outcome: { outcome: "cancelled" } });
        return respond(id, { outcome: { outcome: "selected", optionId: pick.optionId } });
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
