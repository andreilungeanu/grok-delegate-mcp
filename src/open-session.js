import process from "node:process";
import path from "node:path";
import { existsSync, realpathSync } from "node:fs";
import { makeError, rpcNote } from "./errors.js";

// Only a missing session justifies a fresh one. Code and wording together: 2026.08.11 returns
// -32602 `Session "<id>" not found` when missing, but -32603 `Failed to load session "<id>": <cause>`
// when restore fails, and the cause can carry the same words. A missed match costs a recoverable
// resume-failed; a false one, a turn run without the caller's context.
function isMissingSession(err) {
  // Grok Build 2.0.6: -32603 FS_NOT_FOUND. A load from another existing directory succeeds
  // (measured), and the workspace was checked, so the path it cannot find is the session's.
  if (err?.code === -32603 && err?.dataCode === "FS_NOT_FOUND") return true;
  const message = err?.message || "";
  return err?.code === -32602
    && /\bsession\b/i.test(message)
    && /\bnot found\b|\bdoes not exist\b|\bunknown session\b|\bno such session\b/i.test(message);
}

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
