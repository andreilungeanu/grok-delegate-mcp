import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { runDelegate } from "../src/delegate.js";
import { runDoctor } from "../src/doctor.js";
import { resolveAcpSpawn } from "../src/spawn.js";

const win32 = process.platform === "win32";

// Puts a real `grok` launcher first on PATH. It logs its name, folder and args, then exits, so the
// handshake fails after the launch. The workspace holds a launcher of the same name.
async function withLauncher(vars, run) {
  const root = realpathSync.native(mkdtempSync(path.join(tmpdir(), "launch cwd ")));
  const bin = path.join(root, "bin");
  const workspace = path.join(root, "work space");
  const log = path.join(root, "log.jsonl");
  const script = path.join(root, "record.mjs");
  const pathKey = Object.keys(process.env).find((k) => k.toUpperCase() === "PATH") || "PATH";
  writeFileSync(script, `import { appendFileSync } from "node:fs";
const [log, name, ...args] = process.argv.slice(2);
appendFileSync(log, JSON.stringify({ name, cwd: process.cwd(), args }) + "\\n");
if (args[0] === "--version") console.log("other 1.0.0");
`);
  for (const [dir, name] of [[bin, "installed"], [workspace, "workspace"]]) {
    mkdirSync(dir);
    writeFileSync(path.join(dir, win32 ? "grok.cmd" : "grok"), win32
      ? `@"${process.execPath}" "${script}" "${log}" ${name} %*\r\n`
      : `#!/bin/sh\nexec "${process.execPath}" "${script}" "${log}" ${name} "$@"\n`, { mode: 0o755 });
  }
  // Some hosts set this, and cmd.exe then skips its current folder, which hides the workspace launcher.
  const set = { NoDefaultCurrentDirectoryInExePath: undefined, ACP_AGENT_COMMAND: undefined, ACP_AGENT_ARGS: undefined, [pathKey]: bin + path.delimiter + process.env[pathKey], ...vars };
  const prev = Object.fromEntries(Object.keys(set).map((k) => [k, process.env[k]]));
  const apply = (values) => {
    for (const [k, v] of Object.entries(values)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  };
  try {
    apply(set);
    await run(workspace);
    const launches = existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").map((l) => JSON.parse(l)) : [];
    return { workspace, launch: launches.find((l) => l.args.includes("stdio")) };
  } finally {
    apply(prev);
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}

const delegate = (workspace) => assert.rejects(() => runDelegate({ spec: "task", workspace }));

test("delegate starts the installed agent in the workspace, not a launcher found there", async () => {
  const { workspace, launch } = await withLauncher({}, delegate);
  assert.deepEqual(launch, { name: "installed", cwd: workspace, args: ["agent", "--no-leader", "stdio"] });
});

test("doctor's handshake starts the agent in the workspace as delegate does", async () => {
  const { workspace, launch } = await withLauncher({}, (dir) => runDoctor({ deep: true, workspace: dir }));
  assert.equal(launch?.name, "installed");
  assert.equal(launch.cwd, workspace);
});

test("an overridden launch keeps the server's folder, which its relative paths start from", async () => {
  const { launch } = await withLauncher({ ACP_AGENT_ARGS: "./rel stdio" }, delegate);
  assert.equal(launch.cwd, realpathSync.native(process.cwd()));
});

test("on win32 a UNC workspace leaves the agent in the server's folder", { skip: !win32 && "cmd.exe" }, async () => {
  await withLauncher({}, () => {
    assert.equal(resolveAcpSpawn("\\\\server\\share\\repo").options.cwd, undefined);
  });
});
