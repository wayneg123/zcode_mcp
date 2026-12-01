/**
 * ZCode Protocol client — speaks the zcode app-server protocol over stdio.
 *
 * Wire format (reverse-engineered from ZCode 0.16.9):
 *   - line-delimited JSON, NOT JSON-RPC (a `jsonrpc` key is rejected by strict zod schemas)
 *   - client request:      {id: number, method: string, params: object}
 *   - server response:     {id: number, result?: object, error?: {code, message, data}}
 *   - server -> client:    {id: string, method, params} (request) or {method, params} (notification)
 *
 * The app-server has no account providers of its own: the hosting client (normally the
 * ZCode desktop app) pushes provider definitions via `provider/updateAccountConfig` and
 * answers `interaction/requestProviderRuntimeHeaders` with credentials. We replay that
 * role using the locally stored zcode credentials (~/.zcode/v2/credentials.json).
 */
import { fork, execFile, execFileSync, type ChildProcess } from "node:child_process";
import {
  existsSync,
  readFileSync,
  readdirSync,
  writeFileSync,
  statSync,
  mkdirSync,
  symlinkSync,
  rmSync,
  realpathSync,
} from "node:fs";
import { arch, homedir, platform, userInfo } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createHash, createDecipheriv } from "node:crypto";
import { EventEmitter } from "node:events";

export const DEFAULT_ZCODE_BIN = "/Applications/ZCode.app/Contents/Resources/glm/zcode.cjs";

/** zcode >= 4 keeps the credential master key in the OS keychain under this service name. */
const KEYCHAIN_SERVICE = "ZCode Credential Encryption";
const KEYCHAIN_TIMEOUT_MS = 120_000;

/**
 * Opt-in keychain cache in items owned by this bridge. zcode's own master-key item is bound to
 * ZCode.app's team-id partition, so every read by /usr/bin/security prompts and "Always Allow"
 * cannot stick; items that `security` creates itself are readable by it without a prompt.
 *   ZCODE_MCP_KEYCHAIN_CACHE=1 (or apikey)  cache each decrypted api key; a re-login (new record)
 *                                           costs one prompt. zcode's master key is never copied.
 *   ZCODE_MCP_KEYCHAIN_CACHE=master         cache zcode's master key; after the first prompt, new
 *                                           records decrypt silently too. Broadest exposure: any
 *                                           same-user process can read it and decrypt every zcode
 *                                           credential (account tokens included).
 */
const KEY_CACHE_SERVICE = "zcode-mcp provider api key";
const MASTER_CACHE_SERVICE = "zcode-mcp zcode master key";
const KEY_CACHE_TIMEOUT_MS = 15_000;
// Values are written through `security -i` on stdin (never argv); keep them to quote-safe characters.
const CACHEABLE_KEY_RE = /^[A-Za-z0-9._-]{8,1024}$/;
const CACHE_ACCOUNT_RE = /^[A-Za-z0-9:._@-]{1,256}$/;

const credentialsPath = (): string => join(homedir(), ".zcode/v2/credentials.json");
const keyFingerprint = (key: Buffer): string => createHash("sha256").update(key).digest("hex").slice(0, 24);

function keyCacheMode(): "apikey" | "master" | null {
  if (platform() !== "darwin") return null;
  const v = process.env.ZCODE_MCP_KEYCHAIN_CACHE?.trim();
  if (v === "1" || v === "apikey") return "apikey";
  if (v === "master") return "master";
  return null;
}

/**
 * Run /usr/bin/security against the user's real keychains. `security` finds them via $HOME, but the
 * keychain belongs to the account, not to whatever HOME this process was given (sandboxes, tests).
 */
function runSecurity(args: string[], stdin?: string, timeoutMs = KEY_CACHE_TIMEOUT_MS): Promise<string> {
  return new Promise((ok, fail) => {
    const env = { ...process.env, HOME: userInfo().homedir };
    const child = execFile("security", args, { encoding: "utf8", timeout: timeoutMs, env }, (err, stdout) =>
      err ? fail(err) : ok(stdout),
    );
    child.stdin?.end(stdin ?? "");
  });
}

interface KeyCacheRef {
  /** providerId + which credential store it came from (so separate HOMEs never share an entry). */
  account: string;
  /** Hash of the encrypted record: changes whenever zcode re-issues or re-encrypts the key. */
  tag: string;
}

async function readCachedSecret(service: string, ref: KeyCacheRef): Promise<string | null> {
  try {
    const attrs = await runSecurity(["find-generic-password", "-s", service, "-a", ref.account]);
    if (!attrs.includes(`"icmt"<blob>="${ref.tag}"`)) return null; // stale or absent
    const value = (await runSecurity(["find-generic-password", "-s", service, "-a", ref.account, "-w"])).trim();
    return CACHEABLE_KEY_RE.test(value) ? value : null;
  } catch {
    return null;
  }
}

async function writeCachedSecret(service: string, ref: KeyCacheRef, value: string): Promise<boolean> {
  if (!CACHEABLE_KEY_RE.test(value) || !CACHE_ACCOUNT_RE.test(ref.account) || !/^[a-f0-9]+$/.test(ref.tag)) return false;
  const line =
    `add-generic-password -U -s "${service}" -a "${ref.account}" -j "${ref.tag}"` +
    ` -l "${service}" -w "${value}"\n`;
  await runSecurity(["-i"], line);
  return (await readCachedSecret(service, ref)) === value;
}

const ACCOUNT_PROVIDERS = [
  "account:zai-individual-coding-plan",
  "account:zai-team-coding-plan",
  "account:zai-start-plan",
  "account:bigmodel-individual-coding-plan",
  "account:bigmodel-team-coding-plan",
  "account:bigmodel-start-plan",
  "account:zai-offpeak-idle-plan",
  "account:bigmodel-offpeak-idle-plan",
] as const;

export type PermissionMode = "plan" | "build" | "edit" | "yolo" | "guarded" | "auto";

export interface ModelRef {
  providerId: string;
  modelId: string;
}

export interface AvailableModel extends ModelRef {
  label?: string;
  contextWindow?: number;
  maxOutputTokens?: number;
  reasoning?: { levels?: { value: string }[]; defaultLevel?: string };
}

export interface TurnResult {
  ok: boolean;
  error?: { code?: string; message?: string };
}

export interface MessagePart {
  type: string;
  text?: string;
  /** zcode >= 4: the tool name as a string; older builds: an object with `name`. */
  tool?: string | { name?: string; state?: { status?: string; output?: string } };
  cost?: { totalCostUsd?: number };
  tokens?: { input?: number; output?: number };
}

export interface SessionMessage {
  info: {
    role?: string;
    error?: { data?: { message?: string; code?: string } };
    modelId?: string;
    providerId?: string;
    time?: { created?: number; completed?: number };
  };
  parts?: MessagePart[];
}

interface TurnWaiter {
  resolve: (r: TurnResult) => void;
  reject: (e: Error) => void;
}

export class ZcodeProtocolError extends Error {
  constructor(
    message: string,
    public readonly code?: number | string,
    public readonly data?: unknown,
  ) {
    super(message);
    this.name = "ZcodeProtocolError";
  }
}

export class ZcodeProtocolClient extends EventEmitter {
  private child: ChildProcess | null = null;
  private nextId = 1;
  private pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void; method: string }>();
  private turnWaiters = new Map<string, TurnWaiter>();
  private booted = false;
  private buffer = "";
  private startWaiters: (() => void)[] = [];

  constructor(
    private readonly binPath: string = process.env.ZCODE_BIN ?? DEFAULT_ZCODE_BIN,
    private readonly logger: (msg: string) => void = () => {},
  ) {
    super();
  }

  get binaryPath(): string {
    return this.binPath;
  }

  /**
   * Pick the Node runtime for the app-server child. zcode >= 0.17 needs a Node whose
   * node:sqlite exposes `isTransaction` (Node >= 24); older system nodes crash the
   * CLI's SQLite migrations with a generic "sql_failed". Preference: ZCODE_NODE_BIN >
   * bundled runtime under ~/.zcode-mcp/runtime (version read from the directory name,
   * no child process spawned here) > system node (only if >= 24).
   */
  private resolveNodeRuntime(): string {
    const checked = (bin: string): string | null =>
      existsSync(bin) && statSync(bin).isFile() ? bin : null;

    if (process.env.ZCODE_NODE_BIN) {
      const bin = checked(process.env.ZCODE_NODE_BIN);
      if (bin) return bin;
      this.logger(`ZCODE_NODE_BIN points nowhere usable: ${process.env.ZCODE_NODE_BIN}`);
    }
    try {
      const runtimeDir = join(homedir(), ".zcode-mcp", "runtime");
      if (existsSync(runtimeDir)) {
        for (const name of readdirSync(runtimeDir).sort().reverse()) {
          // Official tarballs extract as node-v24.21.0-darwin-arm64 (note the "v").
          const m = name.match(/^node-v(\d+)\./);
          if (m && Number(m[1]) >= 24) {
            const bin = checked(join(runtimeDir, name, "bin", "node"));
            if (bin) return bin;
          }
        }
      }
    } catch { /* best effort */ }

    const systemMajor = Number(process.versions.node.split(".")[0]);
    if (Number.isFinite(systemMajor) && systemMajor >= 24) return process.execPath;

    throw new ZcodeProtocolError(
      "zcode 0.17+ requires Node >= 24 for its SQLite migrations (node:sqlite isTransaction). " +
        "Install Node 24+, or set ZCODE_NODE_BIN, or unpack a portable Node 24 into ~/.zcode-mcp/runtime/ (see README).",
    );
  }

  /**
   * Validate the configured zcode entry script and expose it as a symlink at
   * <dir>/zcode-entry.cjs so the child is always forked from a fixed relative
   * filename (no dynamic command path anywhere). Returns the directory.
   */
  private prepareEntryLink(): string {
    const p = realpathSync(this.binPath);
    if (!p.startsWith("/") || !p.endsWith(".cjs")) {
      throw new ZcodeProtocolError(
        `invalid ZCODE_BIN (want an absolute path to the zcode .cjs entry script): ${this.binPath}`,
      );
    }
    if (!existsSync(p) || !statSync(p).isFile()) {
      throw new ZcodeProtocolError(`zcode CLI not found at ${this.binPath}. Set ZCODE_BIN to the zcode.cjs path.`);
    }
    const dir = join(homedir(), ".zcode-mcp");
    mkdirSync(dir, { recursive: true });
    try {
      rmSync(join(dir, "zcode-entry.cjs"), { force: true });
      symlinkSync(p, join(dir, "zcode-entry.cjs"));

      // Newer app bundles locate their bundled provider config next to argv[1].
      // Mirror that layout beside the stable entrypoint symlink so zcode can
      // materialize and refresh its active provider config normally.
      const bundledProvider = [
        join(dirname(p), "provider/zcode-builtin.json"),
        join(dirname(dirname(p)), "config/provider/zcode-builtin.json"),
      ].find((candidate) => existsSync(candidate));
      if (bundledProvider) {
        const providerDir = join(dir, "provider");
        mkdirSync(providerDir, { recursive: true });
        rmSync(join(providerDir, "zcode-builtin.json"), { force: true });
        symlinkSync(bundledProvider, join(providerDir, "zcode-builtin.json"));
      }
    } catch {
      // A stale link will fail loudly at fork time.
    }
    return dir;
  }

  /** Start the app-server child and push the account provider config. */
  async start(): Promise<void> {
    if (this.booted) return;
    const entryDir = this.prepareEntryLink();
    const nodeBin = this.resolveNodeRuntime();
    const env = this.buildChildEnv();
    this.child = fork("zcode-entry.cjs", ["app-server"], {
      cwd: entryDir,
      // zcode 0.17+ needs Node >= 24 (node:sqlite isTransaction); execPath selects it.
      execPath: nodeBin,
      // "ipc" is required by fork(); the protocol itself runs over the stdin/stdout pipes.
      stdio: ["pipe", "pipe", "pipe", "ipc"],
      env,
    });
    this.child.stdout!.setEncoding("utf8");
    this.child.stdout!.on("data", (chunk: string) => this.onStdout(chunk));
    // When forked with an IPC channel, the app-server delivers notifications via
    // process.send() instead of stdout — accept both.
    this.child.on("message", (m: unknown) => {
      if (m && typeof m === "object") this.handleMessage(m);
    });
    this.child.stderr!.setEncoding("utf8");
    this.child.stderr!.on("data", (c: string) => this.logger(`[app-server stderr] ${c.trim().slice(0, 400)}`));
    this.child.on("exit", (code, signal) => {
      this.booted = false;
      this.child = null;
      const exited = new ZcodeProtocolError(`app-server exited (${signal ?? code})`);
      for (const [, p] of this.pending) p.reject(exited);
      this.pending.clear();
      for (const w of [...this.turnWaiters.values()]) w.reject(exited);
      this.turnWaiters.clear();
      this.emit("exit");
    });

    await this.waitForStartup();
    await this.pushAccountProviders();
    this.booted = true;
  }

  async stop(): Promise<void> {
    this.child?.kill("SIGKILL");
    this.child = null;
    this.booted = false;
  }

  /** Create a session; returns {sessionId, models}. */
  async createSession(
    workspacePath: string,
    mode: PermissionMode = "yolo",
  ): Promise<{ sessionId: string; models: AvailableModel[] }> {
    const res = await this.request("session/create", {
      workspace: { workspacePath, workspaceKey: workspacePath },
      mode,
      titleGenerationEnabled: false,
    });
    const snap = res?.value ?? res;
    const sessionId = snap?.session?.sessionId;
    if (!sessionId) throw new ZcodeProtocolError("session/create returned no sessionId");
    await this.request("session/subscribe", { sessionId, deliveryKind: "desktop-continuous" }).catch(() => {});
    // Snapshot entries are {ref: {providerId, modelId}, label, ...} — flatten to ModelRef.
    const models = ((snap?.settings?.model?.available ?? []) as any[])
      .map((m) => ({
        providerId: m.ref?.providerId ?? m.providerId,
        modelId: m.ref?.modelId ?? m.modelId,
        label: m.label,
        contextWindow: m.contextWindow,
        maxOutputTokens: m.maxOutputTokens,
        reasoning: m.reasoning,
      }))
      .filter((m) => typeof m.providerId === "string" && typeof m.modelId === "string") as AvailableModel[];
    return { sessionId, models };
  }

  /** Re-attach to an existing session from a previous server run. */
  async resumeSession(sessionId: string, workspacePath?: string): Promise<{ sessionId: string }> {
    await this.request("session/resume", {
      sessionId,
      ...(workspacePath ? { workspace: { workspacePath, workspaceKey: workspacePath } } : {}),
    });
    await this.request("session/subscribe", { sessionId, deliveryKind: "desktop-continuous" }).catch(() => {});
    return { sessionId };
  }

  /** Run one turn: send a prompt and resolve when the turn completes or fails. */
  async runTurn(
    sessionId: string,
    content: string,
    model: ModelRef,
    reasoningLevel?: string,
    timeoutMs?: number,
  ): Promise<TurnResult> {
    if (this.turnWaiters.has(sessionId)) {
      throw new ZcodeProtocolError(`a turn is already running in ${sessionId}; wait for it or use a new session`, "turn_busy");
    }
    let timer: NodeJS.Timeout | undefined;
    let entry!: TurnWaiter;
    const waiter = new Promise<TurnResult>((resolve, reject) => {
      entry = {
        resolve: (r) => {
          clearTimeout(timer);
          if (this.turnWaiters.get(sessionId) === entry) this.turnWaiters.delete(sessionId);
          resolve(r);
        },
        reject: (e) => {
          clearTimeout(timer);
          if (this.turnWaiters.get(sessionId) === entry) this.turnWaiters.delete(sessionId);
          reject(e);
        },
      };
      timer = setTimeout(() => {
        this.request("session/stop", { sessionId }).catch(() => {});
        entry.reject(new ZcodeProtocolError(`turn timed out after ${timeoutMs}ms`, "turn_timeout"));
      }, timeoutMs ?? 600_000);
      this.turnWaiters.set(sessionId, entry);
    });
    // The timer may reject before `return waiter` hands it to the caller (e.g. a slow
    // session/send); mark it handled so that can never become a process-killing unhandled
    // rejection. The caller still awaits the same promise and still sees the rejection.
    waiter.catch(() => {});
    try {
      await this.request("session/send", {
        sessionId,
        content,
        modelSelection: {
          providerId: model.providerId,
          modelId: model.modelId,
          ...(reasoningLevel ? { options: { reasoningLevel } } : {}),
        },
      });
    } catch (e) {
      // The turn never started: drop the waiter so its timer cannot fire later (that used to
      // stop an unrelated turn and crash the server with an unhandled rejection).
      entry.reject(e instanceof Error ? e : new Error(String(e)));
      throw e;
    }
    return waiter;
  }

  /** Ask the app-server to stop the running turn of a session (best effort). */
  async stopTurn(sessionId: string, timeoutMs = 5_000): Promise<void> {
    await this.request("session/stop", { sessionId }, timeoutMs).catch(() => {});
  }

  async readMessages(sessionId: string): Promise<SessionMessage[]> {
    const res = await this.request("session/messages", { sessionId });
    return (res?.messages ?? []) as SessionMessage[];
  }

  async listSessions(workspacePath?: string): Promise<any[]> {
    const res = await this.request("session/list", {
      ...(workspacePath ? { workspace: { workspacePath, workspaceKey: workspacePath } } : {}),
      limit: 20,
    });
    return (res?.sessions ?? res?.value ?? []) as any[];
  }

  async disposeSession(sessionId: string): Promise<void> {
    await this.request("session/close", { sessionId }).catch(() => {});
  }

  // ---- internals -------------------------------------------------------------

  private request(method: string, params: unknown, timeoutMs = 30_000): Promise<any> {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new ZcodeProtocolError(`timeout waiting for ${method}`, "request_timeout"));
      }, timeoutMs);
      this.pending.set(id, {
        resolve: (v) => { clearTimeout(timer); resolve(v); },
        reject: (e) => { clearTimeout(timer); reject(e); },
        method,
      });
      this.child?.stdin?.write(JSON.stringify({ id, method, params }) + "\n");
    });
  }

  private respond(id: unknown, result: unknown): void {
    this.child?.stdin?.write(JSON.stringify({ id, result }) + "\n");
  }

  private onStdout(chunk: string): void {
    this.buffer += chunk;
    let nl: number;
    while ((nl = this.buffer.indexOf("\n")) >= 0) {
      const line = this.buffer.slice(0, nl).trim();
      this.buffer = this.buffer.slice(nl + 1);
      if (!line) continue;
      let msg: any;
      try { msg = JSON.parse(line); } catch { continue; }
      this.handleMessage(msg);
    }
  }

  private waitForStartup(): Promise<void> {
    return new Promise((resolve) => {
      const check = () => resolve();
      this.startWaiters.push(check);
      // The first notification (startup/storageState) means the process is alive.
      setTimeout(check, 1500);
    });
  }

  private handleMessage(msg: any): void {
    if (this.startWaiters.length && (msg.method || msg.result !== undefined)) {
      const w = this.startWaiters;
      this.startWaiters = [];
      for (const fn of w) fn();
    }
    if (typeof msg.id === "number" && (msg.result !== undefined || msg.error !== undefined)) {
      const p = this.pending.get(msg.id);
      if (p) {
        this.pending.delete(msg.id);
        if (msg.error) {
          p.reject(new ZcodeProtocolError(msg.error.message ?? "protocol error", msg.error.code, msg.error.data));
        } else {
          p.resolve(msg.result);
        }
      }
      return;
    }
    if (!msg.method) return;
    if (msg.method === "session/event") {
      const payload = msg.params?.payload ?? {};
      const sid = msg.params?.sessionId ?? payload.sessionId;
      this.emit("session-event", msg.params ?? {});
      // Event type lives at params.type (top level); payload.type appears on some variants.
      const type = (msg.params?.type ?? payload.type) as string | undefined;
      if (type === "turn.completed" || type === "turn.failed" || type === "turn.ended") {
        this.logger(`turn event ${type} (sessionId=${sid ?? "?"}, waiters=${this.turnWaiters.size})`);
        // An event naming a session only ever settles that session's turn; the single-waiter
        // fallback is reserved for events that carry no session id at all.
        const waiter = sid
          ? this.turnWaiters.get(sid)
          : this.turnWaiters.size === 1
            ? [...this.turnWaiters.values()][0]
            : undefined;
        if (waiter) {
          waiter.resolve({
            ok: type !== "turn.failed",
            error: payload.error ? { code: payload.error.code, message: payload.error.message } : undefined,
          });
        }
      }
      return;
    }
    // server -> client requests: we must answer or turns hang.
    if (msg.method === "session/requestRuntimePreferences") {
      this.respond(msg.id, {
        nativeSearchEnhancementsEnabled: true,
        memoryEnabled: true,
        askUserQuestionAutoResolutionEnabled: true,
        modelContextBudgetStrategy: "preflight-v1",
      });
      return;
    }
    if (msg.method === "interaction/requestProviderRuntimeHeaders") {
      const providerId = typeof msg.params?.providerId === "string" ? (msg.params.providerId as string) : undefined;
      // Async: decrypting a v2 credential may wait on a keychain prompt; never block the event loop.
      void (async () => {
        const apiKey = providerId ? await this.readProviderApiKey(providerId) : null;
        this.respond(
          msg.id,
          apiKey
            ? { headersApplied: true, requestAuth: { apiKey } }
            : { headersApplied: false, errorMessage: `no usable credential for ${providerId}` },
        );
      })();
      return;
    }
    // Permission / user-input / credential-cipher / official-mcp-auth interactions: deny
    // (headless callers cannot answer, and this bridge never encrypts into zcode's store).
    if (msg.method.startsWith("interaction/")) {
      this.logger(`denied ${msg.method}`);
      this.respond(msg.id, { decision: "deny" });
      return;
    }
    // Other notifications (startup/storageState, state.updated, telemetry...) are ignored.
  }

  private buildChildEnv(): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = { ...process.env };
    // The CLI bundle identifies itself as 0.0.0-dev, while the desktop host
    // materializes provider config under its real app version. Reuse that
    // active config so account revisions match the desktop account payload.
    if (!env.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE && platform() === "darwin") {
      try {
        const resourcesDir = dirname(dirname(realpathSync(this.binPath)));
        const infoPlist = join(dirname(resourcesDir), "Info.plist");
        const appVersion = execFileSync(
          "plutil",
          ["-extract", "CFBundleShortVersionString", "raw", "-o", "-", infoPlist],
          { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] },
        ).trim();
        const cpu = arch() === "arm64" ? "aarch64" : arch() === "x64" ? "x86_64" : arch();
        const versionDir = join(homedir(), ".zcode/v2/runtime/provider", `darwin-${cpu}`, appVersion);
        const activeConfigs = readdirSync(versionDir)
          .map((entry) => join(versionDir, entry, "zcode-builtin.json"))
          .filter((candidate) => existsSync(candidate))
          .sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs);
        if (activeConfigs[0]) {
          env.ZCODE_BUILTIN_PROVIDER_CONFIG_FILE = activeConfigs[0];
          env.ZCODE_PERSONAL_PROVIDER_CONFIG_FILE = join(homedir(), ".zcode/v2/provider_config.json");
        }
      } catch { /* fall back to zcode's bundled provider discovery */ }
    }
    // Node's bundled CA store misses the chain api.z.ai serves (Sectigo R46/USERTrust cross-sign);
    // export macOS system roots once and hand them to the child. Skip if user already set a bundle.
    if (!env.NODE_EXTRA_CA_CERTS && platform() === "darwin") {
      const pemPath = join(homedir(), ".zcode-mcp-system-roots.pem");
      try {
        if (!existsSync(pemPath)) {
          const pem = execFileSync(
            "security",
            ["find-certificate", "-a", "-p", "/System/Library/Keychains/SystemRootCertificates.keychain"],
            { maxBuffer: 20 * 1024 * 1024, stdio: ["ignore", "pipe", "ignore"] },
          );
          if (pem.length > 1000) writeFileSync(pemPath, pem);
        }
        if (existsSync(pemPath)) env.NODE_EXTRA_CA_CERTS = pemPath;
      } catch { /* best effort */ }
    }
    // zcode honors HTTPS_PROXY; node ignores the macOS system proxy, so forward it when set.
    if (!env.HTTPS_PROXY && env.ZCODE_MCP_AUTO_PROXY !== "0") {
      try {
        const out = execFileSync("scutil", ["--proxy"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
        const host = out.match(/HTTPSProxy : (\S+)/)?.[1];
        const port = out.match(/HTTPSPort : (\d+)/)?.[1];
        if (/HTTPSEnable : 1/.test(out) && host && port) {
          env.HTTPS_PROXY = `http://${host}:${port}`;
          env.HTTP_PROXY = `http://${host}:${port}`;
        }
      } catch { /* best effort */ }
    }
    return env;
  }

  /** Push account provider definitions, mirroring the ZCode desktop app. */
  private async pushAccountProviders(): Promise<void> {
    const providers: Record<string, { access: { type: string; entitled: boolean } }> = {};
    const states: Record<string, Record<string, unknown>> = {};
    const preferred = process.env.ZCODE_PROVIDER ?? "account:bigmodel-individual-coding-plan";
    let currentSet = false;
    const preferredHasCred = this.hasProviderCredential(preferred);
    for (const p of ACCOUNT_PROVIDERS) {
      const hasCred = this.hasProviderCredential(p);
      const isPreferred = p === preferred;
      const entitled = hasCred && (!preferredHasCred || isPreferred);
      const current = entitled && !currentSet;
      providers[p] = { access: { type: "zhipu-account", entitled } };
      states[p] = { availability: entitled ? "available" : "unavailable", entitled, current };
      if (current) currentSet = true;
    }
    await this.request("provider/updateAccountConfig", {
      revision: `account:zcode-mcp:${Date.now()}`,
      basedOnZCodeBuiltinRevision: this.readBuiltinRevision(),
      providers,
      states,
    });
  }

  /** The builtin revision marker the desktop uses; falls back to a static value. */
  private readBuiltinRevision(): string {
    try {
      const logDir = join(homedir(), ".zcode/v2/logs");
      const files = readdirSync(logDir).filter((f) => f.endsWith(".log")).sort();
      for (let i = files.length - 1; i >= 0; i--) {
        const content = readFileSync(join(logDir, files[i]), "utf8");
        const m = content.match(/zcode-builtin:\d+:[a-f0-9]{64}/);
        if (m) return m[0];
      }
    } catch { /* best effort */ }
    return "zcode-builtin:30:88e38574b72855470e74ea688babe38a5e8c14a42c908cb73098e115a0705a5d";
  }

  /** The stored (still encrypted) coding-plan api-key record for a provider, without decrypting it. */
  private findProviderCredential(providerId: string): string | null {
    try {
      const path = credentialsPath();
      if (!existsSync(path)) return null;
      const cred = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
      const prefix = `account-provider:coding-plan:${providerId}:account:`;
      for (const [k, v] of Object.entries(cred)) {
        if (k.startsWith(prefix) && k.endsWith(":api-key") && typeof v === "string" && v.trim()) {
          return v.trim();
        }
      }
    } catch { /* unreadable store counts as "no credential" */ }
    return null;
  }

  /** Whether a credential exists for the provider. Never decrypts (no keychain prompt). */
  hasProviderCredential(providerId: string): boolean {
    return this.findProviderCredential(providerId) !== null;
  }

  /** Find + decrypt the coding-plan api key for a provider. Returns null (and logs why) on failure. */
  async readProviderApiKey(providerId: string): Promise<string | null> {
    const stored = this.findProviderCredential(providerId);
    if (!stored) return null;
    // Only keychain-backed (v2:os) records cost a prompt, so only those are worth caching.
    const cache: KeyCacheRef | null =
      stored.startsWith("enc:v2:os:") && keyCacheMode() === "apikey"
        ? {
            account: `${providerId}@${createHash("sha256").update(resolve(credentialsPath())).digest("hex").slice(0, 16)}`,
            tag: createHash("sha256").update(stored).digest("hex").slice(0, 32),
          }
        : null;
    if (cache) {
      const hit = await readCachedSecret(KEY_CACHE_SERVICE, cache);
      if (hit) {
        this.logger(`using cached api key for ${providerId} (keychain item "${KEY_CACHE_SERVICE}")`);
        return hit;
      }
    }
    try {
      const key = await this.decryptCredential(stored);
      if (cache) {
        const saved = await writeCachedSecret(KEY_CACHE_SERVICE, cache, key).catch(() => false);
        this.logger(saved ? `cached api key for ${providerId}` : `api key for ${providerId} was not cached`);
      }
      return key;
    } catch (e) {
      this.logger(`credential for ${providerId} could not be decrypted: ${e instanceof Error ? e.message : String(e)}`);
      return null;
    }
  }

  /**
   * zcode credential store value formats:
   *   enc:v1:<iv>.<tag>.<ct>               key = sha256(ZCODE_CREDENTIAL_SECRET || machine fallback string)
   *   enc:v2:os:<fp24>:<iv>.<tag>.<ct>     key = 32-byte master key held in the OS keychain (zcode >= 4)
   * All aes-256-gcm with base64url parts. Unknown "enc:" formats fail closed: a ciphertext must
   * never be forwarded as if it were the api key.
   */
  private async decryptCredential(v: string): Promise<string> {
    if (v.startsWith("enc:v2:")) {
      const [source, fingerprint, payload, ...rest] = v.slice("enc:v2:".length).split(":");
      if (rest.length || !payload || !/^[a-f0-9]{24}$/.test(fingerprint ?? "")) {
        throw new ZcodeProtocolError("credential: invalid enc:v2 format");
      }
      if (source !== "os") {
        throw new ZcodeProtocolError(`credential: enc:v2:${source} is not supported (only enc:v2:os)`);
      }
      const key = await this.osMasterKey(fingerprint);
      if (keyFingerprint(key) !== fingerprint) {
        throw new ZcodeProtocolError("credential: keychain master key does not match the stored credential");
      }
      return aesGcmDecrypt(payload, key);
    }
    if (v.startsWith("enc:v1:")) {
      const secret =
        (process.env.ZCODE_CREDENTIAL_SECRET ?? "").trim() ||
        `zcode-credential-fallback:${platform()}:${homedir()}:${userInfo().username}`;
      return aesGcmDecrypt(v.slice("enc:v1:".length), createHash("sha256").update(secret).digest());
    }
    if (v.startsWith("enc:")) throw new ZcodeProtocolError("credential: unsupported encryption format");
    return v; // legacy plaintext record
  }

  private osKey: { fingerprint: string; key: Promise<Buffer> } | null = null;

  /**
   * zcode's credential master key for records carrying `fingerprint`, memoized per process.
   * Order: in-memory > bridge-owned cache (ZCODE_MCP_KEYCHAIN_CACHE=master) > zcode's own keychain
   * item, whose ACL trusts ZCode.app only, so macOS asks the user to allow `security` to read it.
   * Failures are not memoized: the next request tries (and, if needed, asks) again.
   */
  private osMasterKey(fingerprint: string): Promise<Buffer> {
    if (this.osKey?.fingerprint === fingerprint) return this.osKey.key;
    if (platform() !== "darwin") {
      return Promise.reject(new ZcodeProtocolError("credential: enc:v2:os credentials are only supported on macOS"));
    }
    const account = createHash("sha256").update(resolve(credentialsPath())).digest("hex");
    const ref: KeyCacheRef = { account, tag: fingerprint };
    const cacheMaster = keyCacheMode() === "master";
    const p = (async () => {
      if (cacheMaster) {
        const cached = await readCachedSecret(MASTER_CACHE_SERVICE, ref);
        const key = cached && /^[A-Za-z0-9_-]{43}$/.test(cached) ? Buffer.from(cached, "base64url") : null;
        if (key && key.length === 32 && keyFingerprint(key) === fingerprint) {
          this.logger(`using cached zcode master key (keychain item "${MASTER_CACHE_SERVICE}")`);
          return key;
        }
      }
      this.logger("reading zcode credential master key from the macOS keychain (a system prompt may appear)");
      const stdout = await runSecurity(
        ["find-generic-password", "-s", KEYCHAIN_SERVICE, "-a", account, "-w"],
        undefined,
        KEYCHAIN_TIMEOUT_MS,
      ).catch((err) => {
        throw new ZcodeProtocolError(`credential: keychain read failed or was denied (${err?.code ?? err?.message ?? err})`);
      });
      const encoded = stdout.trim();
      const key = /^[A-Za-z0-9_-]{43}$/.test(encoded) ? Buffer.from(encoded, "base64url") : null;
      if (!key || key.length !== 32) throw new ZcodeProtocolError("credential: keychain master key has an unexpected format");
      if (cacheMaster && keyFingerprint(key) === fingerprint) {
        const saved = await writeCachedSecret(MASTER_CACHE_SERVICE, ref, encoded).catch(() => false);
        this.logger(saved ? "cached zcode master key" : "zcode master key was not cached");
      }
      return key;
    })();
    this.osKey = { fingerprint, key: p };
    p.catch(() => {
      if (this.osKey?.key === p) this.osKey = null;
    });
    return p;
  }
}

/** Decrypt "<iv>.<tag>.<ciphertext>" (base64url parts, aes-256-gcm, 12-byte iv, 16-byte tag). */
function aesGcmDecrypt(payload: string, key: Buffer): string {
  const parts = payload.split(".");
  if (parts.length !== 3 || parts.some((p) => !/^[A-Za-z0-9_-]+$/.test(p))) {
    throw new ZcodeProtocolError("credential: invalid ciphertext format");
  }
  const [iv, tag, ct] = parts.map((p) => Buffer.from(p, "base64url"));
  if (iv.length !== 12 || tag.length !== 16) throw new ZcodeProtocolError("credential: invalid ciphertext format");
  try {
    const d = createDecipheriv("aes-256-gcm", key, iv);
    d.setAuthTag(tag);
    return Buffer.concat([d.update(ct), d.final()]).toString("utf8");
  } catch {
    throw new ZcodeProtocolError("credential: decryption failed (wrong key or corrupted record)");
  }
}
