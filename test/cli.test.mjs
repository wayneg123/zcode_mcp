// `zc` CLI tests against the mock app-server (no ZCode install needed). Run `npm run build` first.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const MOCK = fileURLToPath(new URL("./fixtures/mock-app-server.cjs", import.meta.url));
const CLI = fileURLToPath(new URL("../dist/cli.js", import.meta.url));

const root = realpathSync(mkdtempSync(join(tmpdir(), "zc-test-")));
const home = join(root, "home");
const work = join(root, "work");
mkdirSync(join(home, ".zcode/v2"), { recursive: true });
mkdirSync(work);
test.after(() => rmSync(root, { recursive: true, force: true }));

const baseEnv = { ...process.env };
for (const k of Object.keys(baseEnv)) if (k.startsWith("ZCODE_")) delete baseEnv[k];

/** Run zc; resolves with exit code and captured output. `onSpawn` can signal the child. */
function zc(args, { input, env = {}, onSpawn } = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI, ...args], {
      cwd: work,
      env: {
        ...baseEnv,
        HOME: home,
        ZCODE_BIN: MOCK,
        ZCODE_NODE_BIN: process.execPath,
        ZCODE_MCP_AUTO_PROXY: "0",
        NODE_EXTRA_CA_CERTS: "/dev/null",
        ...env,
      },
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    child.stdin.end(input ?? "");
    onSpawn?.(child);
    child.on("exit", (code, signal) => resolve({ code, signal, stdout, stderr }));
  });
}

test("prints the answer on stdout and the summary on stderr", async () => {
  const r = await zc(["fast"]);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.stdout, "done\n");
  assert.match(r.stderr, /session sess_mock-\d+ · GLM-5\.3\/max · Read\(2\), Bash\(1\)/);
  assert.match(r.stderr, /continue: zc -s sess_mock-\d+/);
});

test("--json prints a single parseable object", async () => {
  const r = await zc(["--json", "-q", "fast"]);
  assert.equal(r.code, 0, r.stderr);
  const j = JSON.parse(r.stdout);
  assert.equal(j.ok, true);
  assert.equal(j.text, "done");
  assert.match(j.session_id, /^sess_mock-/);
  assert.equal(j.model, "GLM-5.3");
  assert.equal(r.stderr, "");
});

test("--mode, --model and --reasoning reach zcode; defaults come from the environment", async () => {
  assert.equal((await zc(["--mode", "plan", "-q", "mode"])).stdout, "plan\n");
  assert.equal((await zc(["-q", "mode"], { env: { ZCODE_MCP_DEFAULT_MODE: "guarded" } })).stdout, "guarded\n");
  const j = JSON.parse((await zc(["--json", "-r", "low", "fast"])).stdout);
  assert.equal(j.reasoning, "low");
  const e = JSON.parse((await zc(["--json", "fast"], { env: { ZCODE_REASONING: "high" } })).stdout);
  assert.equal(e.reasoning, "high");
  const bad = await zc(["-m", "GPT-9", "fast"]);
  assert.equal(bad.code, 1);
  assert.match(bad.stderr, /model "GPT-9" not available/);
});

test("stdin: '-' appends piped input to the prompt; no words at all reads the prompt from stdin", async () => {
  assert.equal((await zc(["-q", "echo:", "-"], { input: "piped text" })).stdout, "echo:\n\npiped text\n");
  assert.equal((await zc(["-q"], { input: "echo:only stdin" })).stdout, "echo:only stdin\n");
});

test("a failing task exits 1 with the reason on stderr (and in JSON)", async () => {
  const r = await zc(["send-error"]);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /already running/);
  const j = await zc(["--json", "send-error"]);
  assert.equal(j.code, 1);
  assert.equal(JSON.parse(j.stdout).ok, false);
});

test("ZCODE_MCP_ALLOWED_ROOTS applies to the CLI too", async () => {
  const r = await zc(["fast"], { env: { ZCODE_MCP_ALLOWED_ROOTS: home } });
  assert.equal(r.code, 1);
  assert.match(r.stderr, /outside ZCODE_MCP_ALLOWED_ROOTS/);
  assert.equal(r.stdout, "");
});

test("usage errors exit 2 before anything starts", async () => {
  for (const args of [["--bogus", "x"], ["--timeout", "5", "x"], ["--mode", "root", "x"], ["-s", "sess_a", "-c", "x"], []]) {
    const r = await zc(args);
    assert.equal(r.code, 2, `${args.join(" ")}: ${r.stderr}`);
  }
  assert.equal((await zc(["-s", "not-a-session", "x"])).code, 1);
});

test("--session resumes; --continue without history fails clearly", async () => {
  const r = await zc(["-s", "sess_from-earlier", "fast"]);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stderr, /session sess_from-earlier/);
  const c = await zc(["-c", "fast"]);
  assert.equal(c.code, 1);
  assert.match(c.stderr, /no previous session/);
});

test("Ctrl-C stops the turn and exits 130", async () => {
  const started = Date.now();
  const r = await zc(["slow"], { onSpawn: (child) => setTimeout(() => child.kill("SIGINT"), 1000) });
  assert.equal(r.code, 130, r.stderr);
  assert.match(r.stderr, /interrupting/);
  assert.ok(Date.now() - started < 1400, "exited promptly instead of waiting for the turn");
});

test("check and models subcommands", async () => {
  const c = await zc(["check"]);
  assert.equal(c.code, 0, c.stderr);
  assert.match(c.stdout, /^status: ok$/m);
  const m = await zc(["models"]);
  assert.equal(m.code, 0, m.stderr);
  assert.match(m.stdout, /GLM-5\.3 .*← default \(max\)/);
});
