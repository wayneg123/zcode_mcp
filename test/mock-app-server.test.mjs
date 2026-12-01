// Regression tests that drive dist/index.js against a mock app-server (no ZCode install needed).
// Run `npm run build` first.
import assert from "node:assert/strict";
import { createCipheriv, createHash, randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { platform, tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const MOCK = fileURLToPath(new URL("./fixtures/mock-app-server.cjs", import.meta.url));
const SERVER = fileURLToPath(new URL("../dist/index.js", import.meta.url));

/** `root` reuses an earlier server's directories, i.e. a server restart with the same HOME. */
async function startServer(t, { env = {}, credentials, root: reuse } = {}) {
  const root = reuse ?? realpathSync(mkdtempSync(join(tmpdir(), "zcode-mcp-test-")));
  if (!reuse) t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, "home");
  const work = join(root, "work");
  mkdirSync(join(home, ".zcode/v2"), { recursive: true });
  mkdirSync(work, { recursive: true });
  if (credentials) writeFileSync(join(home, ".zcode/v2/credentials.json"), JSON.stringify(credentials));

  const childEnv = { ...process.env };
  delete childEnv.ZCODE_CREDENTIAL_SECRET;
  delete childEnv.ZCODE_MCP_ALLOWED_ROOTS;
  delete childEnv.ZCODE_MCP_DEFAULT_MODE;
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [SERVER],
    env: {
      ...childEnv,
      HOME: home,
      ZCODE_BIN: MOCK,
      ZCODE_NODE_BIN: process.execPath,
      ZCODE_MCP_AUTO_PROXY: "0",
      NODE_EXTRA_CA_CERTS: "/dev/null",
      ...env,
    },
    stderr: "pipe",
  });
  const client = new Client({ name: "mock-test", version: "0.0.0" });
  let closed = false;
  client.onclose = () => { closed = true; };
  await client.connect(transport);
  t.after(() => client.close().catch(() => {}));

  const run = async (args) => {
    const r = await client.callTool({ name: "zcode_run", arguments: { cwd: work, ...args } }, undefined, { timeout: 60_000 });
    return { isError: r.isError === true, text: r.content?.[0]?.text ?? "" };
  };
  const stop = () => client.close().catch(() => {});
  return { client, run, stop, root, home, work, isClosed: () => closed };
}

const sessionOf = (text) => text.match(/session_id: (sess_\S+)/)?.[1];

test("a completion event for another session does not end this turn", async (t) => {
  const { run } = await startServer(t);
  const started = Date.now();
  const r = await run({ prompt: "wrong-sid" });
  assert.equal(r.isError, false, r.text);
  assert.ok(Date.now() - started >= 1400, `returned after ${Date.now() - started}ms, before its own turn finished`);
});

test("a failed session/send does not crash the server when the turn timeout elapses", { timeout: 40_000 }, async (t) => {
  const { client, run, isClosed } = await startServer(t);
  const r = await run({ prompt: "send-error", timeout_ms: 10_000 });
  assert.equal(r.isError, true);
  assert.match(r.text, /already running/);
  await new Promise((res) => setTimeout(res, 11_500));
  assert.equal(isClosed(), false, "server process exited");
  await client.listTools(); // still answering
});

test("concurrent turns in one session are refused instead of clobbering each other", async (t) => {
  const { run } = await startServer(t);
  const first = await run({ prompt: "fast" });
  const sid = sessionOf(first.text);
  assert.ok(sid, first.text);
  const [a, b] = await Promise.all([run({ prompt: "slow", session_id: sid }), run({ prompt: "slow", session_id: sid })]);
  const errors = [a, b].filter((r) => r.isError);
  assert.equal(errors.length, 1, `${a.text}\n${b.text}`);
  assert.match(errors[0].text, /already running/);
});

test("resuming a session right after a server restart works (model list is re-fetched)", async (t) => {
  const { run } = await startServer(t);
  const r = await run({ prompt: "fast", session_id: "sess_from-an-earlier-run" });
  assert.equal(r.isError, false, r.text);
  assert.match(r.text, /session_id: sess_from-an-earlier-run/);
});

test("ZCODE_MCP_ALLOWED_ROOTS confines cwd", async (t) => {
  const outside = realpathSync(mkdtempSync(join(tmpdir(), "zcode-mcp-outside-")));
  t.after(() => rmSync(outside, { recursive: true, force: true }));
  const allowedRoot = join(outside, "proj");
  const sibling = join(outside, "proj-evil"); // shares the string prefix, but is not inside the root
  mkdirSync(join(allowedRoot, "sub"), { recursive: true });
  mkdirSync(sibling);
  const { run } = await startServer(t, { env: { ZCODE_MCP_ALLOWED_ROOTS: allowedRoot } });
  for (const cwd of [outside, sibling]) {
    const denied = await run({ prompt: "fast", cwd });
    assert.equal(denied.isError, true, cwd);
    assert.match(denied.text, /outside ZCODE_MCP_ALLOWED_ROOTS/);
  }
  for (const cwd of [allowedRoot, join(allowedRoot, "sub")]) {
    const allowed = await run({ prompt: "fast", cwd });
    assert.equal(allowed.isError, false, allowed.text);
  }
});

test("credentials: v1 and plaintext decrypt; unknown or undecryptable formats fail closed", async (t) => {
  const key = (provider) => `account-provider:coding-plan:${provider}:account:123:api-key`;
  const gcm = (plain, k) => {
    const iv = randomBytes(12);
    const c = createCipheriv("aes-256-gcm", k, iv);
    const ct = Buffer.concat([c.update(plain, "utf8"), c.final()]);
    return [iv, c.getAuthTag(), ct].map((b) => b.toString("base64url")).join(".");
  };
  // The v1 fallback key depends on HOME, which startServer only knows after creating it: write twice.
  const ctx = await startServer(t, { credentials: {} });
  const v1Key = createHash("sha256")
    .update(`zcode-credential-fallback:${platform()}:${ctx.home}:${userInfo().username}`)
    .digest();
  const randomKey = randomBytes(32);
  const fp = createHash("sha256").update(randomKey).digest("hex").slice(0, 24);
  writeFileSync(join(ctx.home, ".zcode/v2/credentials.json"), JSON.stringify({
    [key("account:zai-individual-coding-plan")]: `enc:v1:${gcm("v1-secret", v1Key)}`,
    [key("account:zai-team-coding-plan")]: "plain-secret",
    [key("account:zai-start-plan")]: "enc:v9:opaque-ciphertext",
    [key("account:bigmodel-start-plan")]: `enc:v2:env:${fp}:${gcm("x", randomKey)}`,
    // No keychain item exists for this fake HOME, so the read fails without a prompt.
    [key("account:bigmodel-team-coding-plan")]: `enc:v2:os:${fp}:${gcm("x", randomKey)}`,
  }));

  const headers = async (provider) => JSON.parse((await ctx.run({ prompt: `headers:${provider}` })).text.split("\n\n---")[0]);

  assert.deepEqual(await headers("account:zai-individual-coding-plan"),
    { headersApplied: true, requestAuth: { apiKey: "v1-secret" } });
  assert.deepEqual(await headers("account:zai-team-coding-plan"),
    { headersApplied: true, requestAuth: { apiKey: "plain-secret" } });
  for (const p of ["account:zai-start-plan", "account:bigmodel-start-plan", "account:bigmodel-team-coding-plan"]) {
    const h = await headers(p);
    assert.equal(h.headersApplied, false, `${p}: ${JSON.stringify(h)}`);
    assert.equal(h.requestAuth, undefined);
  }
});

test("ZCODE_MCP_DEFAULT_MODE sets the mode used when the caller omits one", async (t) => {
  const modeOf = async (run, args = {}) => (await run({ prompt: "mode", ...args })).text.split("\n\n---")[0];
  const plain = await startServer(t);
  assert.equal(await modeOf(plain.run), "yolo");
  const guarded = await startServer(t, { env: { ZCODE_MCP_DEFAULT_MODE: "plan" } });
  assert.equal(await modeOf(guarded.run), "plan");
  assert.equal(await modeOf(guarded.run, { mode: "edit" }), "edit");
  const bad = await startServer(t, { env: { ZCODE_MCP_DEFAULT_MODE: "rm -rf" } });
  const r = await bad.run({ prompt: "mode" });
  assert.equal(r.isError, true);
  assert.match(r.text, /invalid ZCODE_MCP_DEFAULT_MODE/);
});

test("a follow-up's result does not repeat the previous turn's answer", async (t) => {
  const { run } = await startServer(t);
  const r = await run({ prompt: "fast" });
  assert.equal(r.isError, false, r.text);
  assert.doesNotMatch(r.text, /STALE-PREVIOUS-TURN/);
  assert.match(r.text, /^done/);
});

// Writes (and afterwards deletes) throwaway items in the login keychain, so it only runs on request:
//   ZCODE_MCP_KEYCHAIN_TESTS=1 npm test
test("keychain: v2:os decrypts, ZCODE_MCP_KEYCHAIN_CACHE serves restarts, a changed record invalidates it", {
  skip: process.env.ZCODE_MCP_KEYCHAIN_TESTS === "1" && platform() === "darwin" ? false : "set ZCODE_MCP_KEYCHAIN_TESTS=1 (macOS)",
}, async (t) => {
  const { execFileSync } = await import("node:child_process");
  const sec = (args, input) => {
    try { return execFileSync("security", args, { input, encoding: "utf8", stdio: ["pipe", "pipe", "ignore"] }); }
    catch { return null; }
  };
  const provider = "account:bigmodel-team-coding-plan";
  const gcm = (plain, k) => {
    const iv = randomBytes(12);
    const c = createCipheriv("aes-256-gcm", k, iv);
    const ct = Buffer.concat([c.update(plain, "utf8"), c.final()]);
    return [iv, c.getAuthTag(), ct].map((b) => b.toString("base64url")).join(".");
  };
  const master = randomBytes(32);
  const fp = createHash("sha256").update(master).digest("hex").slice(0, 24);
  const record = () => `enc:v2:os:${fp}:${gcm("test-api-key.0123456789", master)}`;
  const env = { ZCODE_MCP_KEYCHAIN_CACHE: "1" };

  const first = await startServer(t, { env });
  const credPath = join(first.home, ".zcode/v2/credentials.json");
  const writeCreds = () => writeFileSync(credPath, JSON.stringify({ [`account-provider:coding-plan:${provider}:account:1:api-key`]: record() }));
  const sha = (s) => createHash("sha256").update(s).digest("hex");
  // Stand-in for zcode's own master-key item, keyed to this throwaway HOME.
  const zcodeItem = ["-s", "ZCode Credential Encryption", "-a", sha(credPath)];
  const cacheItem = ["-s", "zcode-mcp provider api key", "-a", `${provider}@${sha(credPath).slice(0, 16)}`];
  t.after(() => { sec(["delete-generic-password", ...zcodeItem]); sec(["delete-generic-password", ...cacheItem]); });
  sec(["-i"], `add-generic-password -U ${zcodeItem.map((a) => `"${a}"`).join(" ")} -w "${master.toString("base64url")}"\n`);
  writeCreds();

  const headers = async (srv) => JSON.parse((await srv.run({ prompt: `headers:${provider}` })).text.split("\n\n---")[0]);

  assert.deepEqual(await headers(first), { headersApplied: true, requestAuth: { apiKey: "test-api-key.0123456789" } });
  assert.match(sec(["find-generic-password", ...cacheItem]) ?? "", /"icmt"<blob>="[a-f0-9]{32}"/, "cache item written");
  await first.stop();

  // zcode's item is gone: only the bridge's cache can answer after a restart.
  sec(["delete-generic-password", ...zcodeItem]);
  const second = await startServer(t, { env, root: first.root });
  assert.deepEqual(await headers(second), { headersApplied: true, requestAuth: { apiKey: "test-api-key.0123456789" } });
  await second.stop();

  // Same key, new ciphertext (what a re-login / rotation looks like): the cache entry no longer applies.
  writeCreds();
  const third = await startServer(t, { env, root: first.root });
  assert.equal((await headers(third)).headersApplied, false);
  await third.stop();

  // Without the opt-in, nothing is read from the cache either.
  sec(["-i"], `add-generic-password -U ${zcodeItem.map((a) => `"${a}"`).join(" ")} -w "${master.toString("base64url")}"\n`);
  sec(["delete-generic-password", ...cacheItem]);
  const plain = await startServer(t, { root: first.root });
  assert.equal((await headers(plain)).headersApplied, true);
  assert.equal(sec(["find-generic-password", ...cacheItem]), null, "no cache item without ZCODE_MCP_KEYCHAIN_CACHE=1");
});

test("keychain: ZCODE_MCP_KEYCHAIN_CACHE=master keeps working after a re-login without asking zcode's item", {
  skip: process.env.ZCODE_MCP_KEYCHAIN_TESTS === "1" && platform() === "darwin" ? false : "set ZCODE_MCP_KEYCHAIN_TESTS=1 (macOS)",
}, async (t) => {
  const { execFileSync } = await import("node:child_process");
  const sec = (args, input) => {
    try { return execFileSync("security", args, { input, encoding: "utf8", stdio: ["pipe", "pipe", "ignore"] }); }
    catch { return null; }
  };
  const provider = "account:bigmodel-team-coding-plan";
  const gcm = (plain, k) => {
    const iv = randomBytes(12);
    const c = createCipheriv("aes-256-gcm", k, iv);
    const ct = Buffer.concat([c.update(plain, "utf8"), c.final()]);
    return [iv, c.getAuthTag(), ct].map((b) => b.toString("base64url")).join(".");
  };
  const fpOf = (k) => createHash("sha256").update(k).digest("hex").slice(0, 24);
  const master = randomBytes(32);
  const env = { ZCODE_MCP_KEYCHAIN_CACHE: "master" };

  const first = await startServer(t, { env });
  const credPath = join(first.home, ".zcode/v2/credentials.json");
  const writeCreds = (k, plain) => writeFileSync(credPath, JSON.stringify({
    [`account-provider:coding-plan:${provider}:account:1:api-key`]: `enc:v2:os:${fpOf(k)}:${gcm(plain, k)}`,
  }));
  const sha = createHash("sha256").update(credPath).digest("hex");
  const zcodeItem = ["-s", "ZCode Credential Encryption", "-a", sha];
  const masterItem = ["-s", "zcode-mcp zcode master key", "-a", sha];
  t.after(() => { sec(["delete-generic-password", ...zcodeItem]); sec(["delete-generic-password", ...masterItem]); });
  sec(["-i"], `add-generic-password -U -s "ZCode Credential Encryption" -a "${sha}" -w "${master.toString("base64url")}"\n`);
  writeCreds(master, "key-before.relogin");

  const headers = async (srv) => JSON.parse((await srv.run({ prompt: `headers:${provider}` })).text.split("\n\n---")[0]);

  assert.deepEqual(await headers(first), { headersApplied: true, requestAuth: { apiKey: "key-before.relogin" } });
  assert.match(sec(["find-generic-password", ...masterItem]) ?? "", new RegExp(`"icmt"<blob>="${fpOf(master)}"`));
  await first.stop();

  // zcode's item is gone and the record changed (a re-login): only the cached master key can help.
  sec(["delete-generic-password", ...zcodeItem]);
  writeCreds(master, "key-after.relogin");
  const second = await startServer(t, { env, root: first.root });
  assert.deepEqual(await headers(second), { headersApplied: true, requestAuth: { apiKey: "key-after.relogin" } });
  await second.stop();

  // zcode regenerated its master key: the cached one must not be used (fingerprint mismatch).
  writeCreds(randomBytes(32), "key-new.master");
  const third = await startServer(t, { env, root: first.root });
  assert.equal((await headers(third)).headersApplied, false);
  await third.stop();
});
