import { makeError } from "./errors.js";

export const DEFAULT_MODEL = "grok-4.7";

// Config option ids differ per model, and a model rejects any id it does not declare. The set is
// knowable only once a model is selected, from the configOptions the agent echoes back.

// ACP marks a reasoning-level selector with category "thought_level" (grok-4.7's reasoning_effort).
// Categories are optional, so ids and names classify too. A match only nominates an option; the
// requested value must still be one it advertises.
const THOUGHT_LEVEL_IDS = new Set(["thinking", "reasoning", "effort", "reasoning_effort", "thought_level"]);
// Never effort, and doctor reports them as currentModel and modes, so option lists leave them out.
const SELECTOR_IDS = new Set(["model", "mode"]);

export function isThoughtLevel(opt) {
  if (opt?.category === "thought_level") return true;
  const id = typeof opt?.id === "string" ? opt.id.toLowerCase() : "";
  if (THOUGHT_LEVEL_IDS.has(id)) return true;
  const name = typeof opt?.name === "string" ? opt.name.toLowerCase() : "";
  return /thinking|reasoning|thought|effort/.test(name);
}

export function optionsFrom(res) {
  return Array.isArray(res?.configOptions) ? res.configOptions : undefined;
}

export function allowedValues(opt) {
  return (Array.isArray(opt?.options) ? opt.options : [])
    .map((o) => o?.value)
    .filter((v) => typeof v === "string");
}

// What a model offers besides the model and mode selectors, as doctor reports it. Optional metadata appears only when the agent sent a string.
export function describeOptions(options) {
  return (Array.isArray(options) ? options : [])
    .filter((o) => typeof o?.id === "string" && !SELECTOR_IDS.has(o.id))
    .map((o) => ({
      id: o.id,
      ...(typeof o.name === "string" ? { name: o.name } : {}),
      ...(typeof o.category === "string" ? { category: o.category } : {}),
      values: allowedValues(o),
      ...(typeof o.currentValue === "string" ? { currentValue: o.currentValue } : {}),
    }));
}

// Every recognized effort option's current value, by id: a model can pair a thinking toggle with a
// level, and either alone misleads. Undefined when none reports a string value.
export function effortSettings(options) {
  const settings = {};
  for (const o of Array.isArray(options) ? options : []) {
    if (isThoughtLevel(o) && typeof o?.id === "string" && typeof o.currentValue === "string") {
      settings[o.id] = o.currentValue;
    }
  }
  return Object.keys(settings).length > 0 ? settings : undefined;
}

// Only values the model advertised, as exact tokens, with no aliases or ranking table. No list, or
// no effort option with a usable id and values, is unavailable.
export function resolveEffort(options, value) {
  if (!Array.isArray(options) || options.length === 0) return { status: "unavailable" };

  const candidates = options.filter(isThoughtLevel);
  const usable = candidates.filter((o) => typeof o?.id === "string");
  const accepted = [...new Set(usable.flatMap(allowedValues))];
  if (usable.length === 0 || accepted.length === 0) return { status: "unavailable" };

  const pick = usable.find((o) => allowedValues(o).includes(value));
  if (pick === undefined) return { status: "invalid", accepted };
  return { status: "matched", id: pick.id, value };
}

// Rejected here, where session/new's model list can be named; set_model's own error does not.
// Agents that report no list are left alone.
function assertKnownModel(client, model) {
  const available = client?.sessionModels?.availableModels;
  if (!Array.isArray(available) || available.length === 0) return;
  const ids = available.map((m) => m?.modelId).filter((id) => typeof id === "string");
  if (ids.length === 0 || ids.includes(model)) return;
  throw makeError("unknown-model", `Unknown model ${JSON.stringify(model)}. This agent offers: ${ids.join(", ")}.`);
}

// With no model named: on a resume the model the session ran on, which the load reply reports
// (measured); otherwise the default where the account offers it, else the model the session opened on.
export function chooseModel(client, model, resumed) {
  const ids = (client?.sessionModels?.availableModels ?? []).map((m) => m?.modelId);
  if (model !== undefined && /[[\]]/.test(model)) {
    throw makeError("unknown-model", `Unknown model ${JSON.stringify(model)}: pass the bare id, and its settings as effort, fast and context.${ids.length ? ` This agent offers: ${ids.join(", ")}.` : ""}`);
  }
  if (model !== undefined) {
    assertKnownModel(client, model);
    return model;
  }
  const current = client?.sessionModels?.currentModelId;
  if (resumed && typeof current === "string" && current && (!ids.length || ids.includes(current))) return current;
  return ids.length && !ids.includes(DEFAULT_MODEL) && typeof current === "string" && current ? current : DEFAULT_MODEL;
}

// For a model that lists an effort option: only an exact value it advertised passes, so a bad
// token never reaches a billed prompt. Missing capability data is not reported as a caller mistake.
export function checkEffort(model, value, modelOptions) {
  const resolved = resolveEffort(modelOptions, value);
  if (resolved.status === "unavailable") {
    throw makeError(
      "effort-options-unavailable",
      `Cannot validate effort ${JSON.stringify(value)} for ${JSON.stringify(model)}:`
        + " the selected model did not report a usable effort option list."
    );
  }
  if (resolved.status === "invalid") {
    throw makeError(
      "invalid-effort",
      `Invalid effort ${JSON.stringify(value)} for ${JSON.stringify(model)}.`
        + ` Accepted: ${JSON.stringify(resolved.accepted)}.`
    );
  }
  return resolved;
}
