import process from "node:process";
import path from "node:path";
import { existsSync, realpathSync } from "node:fs";
import { makeError, rpcNote } from "./errors.js";
import { checkEffort, chooseModel, effortSettings, isThoughtLevel, optionsFrom } from "./model-options.js";

const EFFORT_SETTING = "reasoning_effort";
// One token, so a caller's value cannot add a setting of its own to a model id.
const SETTING_VALUE = /^[\w.-]+$/;

// Only a missing session justifies a fresh one. A load from another existing directory succeeds
// (measured), and the workspace was checked, so the path Grok Build cannot find is the session's.
const isMissingSession = (err) => err?.code === -32603 && err?.dataCode === "FS_NOT_FOUND";

export async function openSession(client, resumeSessionId, workspace) {
  if (!resumeSessionId) return client.newSession(workspace);
  try {
    await client.loadSession(resumeSessionId, workspace);
  } catch (err) {
    if (!isMissingSession(err)) {
      throw makeError(
        "resume-failed",
        `session ${resumeSessionId} could not be loaded: ${err?.message || String(err)}${rpcNote(err)}.`
        + ` The session was not resumed and no fresh session was started — retry, or omit`
        + ` resumeSessionId to start fresh deliberately.`
      );
    }
    return { ...(await client.newSession(workspace)), resumeMissed: true };
  }
  // Grok Build opens a loaded session in the folder it was started in, whatever cwd the load
  // names (measured), so a turn would run where the caller did not point it.
  const opened = client.sessionCwd;
  if (typeof opened === "string" && opened && !sameDirectory(opened, workspace)) {
    throw makeError(
      "resume-workspace-mismatch",
      existsSync(opened)
        ? `session ${resumeSessionId} belongs to ${opened} and opens there, not in ${workspace}.`
          + ` Resume it with workspace ${opened}, or omit resumeSessionId to start fresh in ${workspace}.`
        : `session ${resumeSessionId} belongs to ${opened}, which no longer exists.`
          + ` Omit resumeSessionId to start fresh in ${workspace}.`
    );
  }
  return { sessionId: resumeSessionId }; // load does not echo sessionId
}

// One directory under two spellings: a link, a trailing separator, or on win32 letter case, an
// 8.3 short name or the \\?\ long-path prefix (\\?\UNC\ for a share). The native realpath
// expands a short name; the prefix is stripped for a folder that no longer exists.
export function sameDirectory(a, b) {
  const canonical = (p) => {
    let real;
    const plain = p.replace(/^\\\\\?\\UNC\\/i, "\\\\").replace(/^\\\\\?\\/, "");
    try { real = realpathSync.native(plain); } catch { real = path.resolve(plain); }
    return process.platform === "win32" ? real.toLowerCase() : real;
  };
  return canonical(a) === canonical(b);
}

// Options are not discoverable up front (session/new reports only the default model's; set_model
// returns no list), so probe and read the rejection: "unknown config option: X" (measured) is no such
// knob, and any other propagates.
async function applyConfig(client, sessionId, configId, value) {
  try {
    const res = await client.setConfigOption(sessionId, configId, value);
    return { unsupported: false, res };
  } catch (err) {
    if (err?.code !== -32602 || !/unknown config option/i.test(err?.message || "")) throw err;
    return { unsupported: true };
  }
}

// The id the agent lists for a mode: Grok Build names agent mode `default`.
function modeIdFor(client, mode) {
  const ids = (client?.sessionModes?.availableModes ?? []).map((m) => m?.id);
  return mode === "agent" && !ids.includes("agent") && ids.includes("default") ? "default" : mode;
}

async function applyEffort(client, sessionId, model, resolved) {
  const r = await applyConfig(client, sessionId, resolved.id, resolved.value);
  if (r.unsupported) {
    throw makeError(
      "effort-options-unavailable",
      `Cannot apply effort ${JSON.stringify(resolved.value)} for ${JSON.stringify(model)}:`
        + ` the selected model advertised option ${JSON.stringify(resolved.id)} but rejected it.`
    );
  }
  return r.res;
}

// Selects a model id through the model option, whose reply lists the model's options where
// set_model's does not (measured). An agent without that option, or without the method (-32601),
// gets set_model, and no list.
async function setModelId(client, sessionId, id) {
  try {
    const r = await applyConfig(client, sessionId, "model", id);
    if (!r.unsupported) return optionsFrom(r.res);
  } catch (err) {
    if (err?.code !== -32601) throw err;
  }
  await client.setModel(sessionId, id);
  return undefined;
}

// Grok Build takes a model's settings in its id, model[setting=value,...]. A refusal names one
// setting (measured: "model 'composer-2.5' has no setting 'reasoning_effort'"); one that quotes
// the whole id is taken as an agent with no settings in a model id, and the plain model runs.
// Other wording is settled by the bare id: accepted, the settings were refused; refused, the model.
async function selectModel(client, sessionId, model, settings, selected) {
  const refused = [];
  let rest = settings;
  while (rest.length) {
    const id = `${model}[${rest.map((s) => `${s.name}=${s.value}`).join(",")}]`;
    try {
      return { applied: rest, refused, sent: true, options: await setModelId(client, sessionId, id) };
    } catch (err) {
      if (err?.code !== -32602) throw err;
      const detail = String(err.message).replace(/^Invalid params:\s*/, "");
      const name = /setting '([^']+)'/.exec(detail)?.[1];
      const unread = name === undefined && !detail.includes(id);
      let options;
      if (unread) {
        try {
          options = await setModelId(client, sessionId, model);
        } catch (bare) {
          throw bare?.code === -32602 ? err : bare;
        }
      }
      const dropped = name !== undefined ? rest.filter((s) => s.name === name) : rest;
      if (!dropped.length) throw err;
      const effort = dropped.find((s) => s.name === EFFORT_SETTING);
      if (effort && name === undefined) {
        const why = unread ? `the agent refused ${id} and accepted ${model} alone` : "the model lists no effort option and the agent refused it in the model id";
        throw makeError("effort-options-unavailable", `Cannot apply effort ${JSON.stringify(effort.value)} for ${JSON.stringify(model)}: ${why}: ${detail}`);
      }
      if (effort) {
        throw makeError("invalid-effort", `Effort ${JSON.stringify(effort.value)} is not on offer for ${JSON.stringify(model)}: ${detail}. Omit effort or pass a value the account offers.`);
      }
      // Only a setting the caller asked for is worth a warning.
      refused.push(...dropped.filter((s) => s.asked).map((s) => `${s.arg} ${s.value} was not applied: ${detail}`));
      rest = rest.filter((s) => !dropped.includes(s));
      if (unread) return { applied: [], refused, sent: true, options };
    }
  }
  if (selected) return { applied: [], refused, sent: false };
  return { applied: [], refused, sent: true, options: await setModelId(client, sessionId, model) };
}

/**
 * @param {any} client
 * @param {{ sessionId: string, resumed: boolean, model?: string, effort?: string, fast: boolean, context?: string, mode: string }} opts
 */
export async function configureSession(client, { sessionId, resumed, model, effort, fast, context, mode }) {
  /** @type {string[]} */
  const warnings = [];
  const chosenModel = chooseModel(client, model, resumed);
  const ranOn = client.sessionModels?.currentModelId;
  if (model === undefined && resumed && typeof ranOn === "string" && ranOn && ranOn !== chosenModel) {
    warnings.push(`session ${sessionId} ran on ${ranOn}, which this account does not offer, so ${chosenModel} ran.`);
  }
  // A session serves the model it reports opening on, so a matching id is already selected.
  let selected = client.sessionModels?.currentModelId === chosenModel;
  // The selected model's options as last reported, for effectiveEffort.
  let observedOptions = selected ? client.configOptions : undefined;
  // Effort goes through the option a model lists for it (Grok Build's guide); where it lists
  // none, effort is a setting in the model id like fast and context.
  const settings = [];
  let listedEffort;
  if (effort !== undefined) {
    // Which of the two depends on the model's own list, known once it is selected.
    if (!selected) {
      observedOptions = await setModelId(client, sessionId, chosenModel);
      selected = true;
    }
    if (Array.isArray(observedOptions) && observedOptions.some(isThoughtLevel)) listedEffort = checkEffort(chosenModel, effort, observedOptions);
    else if (SETTING_VALUE.test(effort)) settings.push({ name: EFFORT_SETTING, value: effort, arg: "effort", asked: true });
    else throw makeError("invalid-effort", `Invalid effort ${JSON.stringify(effort)} for ${JSON.stringify(chosenModel)}: not a level name.`);
  }
  // Always sent: the guide has a model's bare name keep the session's tier, and fast=false pick the standard one.
  settings.push({ name: "fast", value: String(fast), arg: "fast", asked: fast === true });
  if (context !== undefined) {
    if (SETTING_VALUE.test(context)) settings.push({ name: "context", value: context, arg: "context", asked: true });
    else warnings.push(`context ${context} was not applied: not a size label or a token count`);
  }
  const { applied, refused, sent, options } = await selectModel(client, sessionId, chosenModel, settings, selected);
  warnings.push(...refused);
  if (sent) observedOptions = options;
  // After the model id, which could otherwise undo it.
  if (listedEffort) {
    observedOptions = optionsFrom(await applyEffort(client, sessionId, chosenModel, listedEffort));
    // The guide has a model without effort support drop the level; the reply then lists another.
    const inForce = effortSettings(observedOptions)?.[listedEffort.id];
    if (inForce !== undefined && inForce !== listedEffort.value) {
      warnings.push(`effort ${listedEffort.value} was not applied: the model reports ${inForce}`);
    }
  }
  await client.setMode(sessionId, modeIdFor(client, mode));
  // What the agent reported or accepted, never a requested value standing in for an unconfirmed one.
  const effectiveEffort = applied.some((s) => s.name === EFFORT_SETTING)
    ? { [EFFORT_SETTING]: effort }
    : effortSettings(observedOptions);
  return { chosenModel, effectiveEffort, warnings };
}
