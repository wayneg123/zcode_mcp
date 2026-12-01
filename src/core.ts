/**
 * Shared front-end logic for the MCP server (index.ts) and the `zc` CLI (cli.ts): input
 * validation, workspace allowlist, model selection, running one turn and summarizing it.
 * Everything a caller passes is validated here before it reaches the protocol layer.
 */
import { existsSync, statSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, isAbsolute, resolve, sep } from "node:path";
import {
  ZcodeProtocolClient,
  ZcodeProtocolError,
  type AvailableModel,
  type PermissionMode,
  type SessionMessage,
} from "./protocol.js";

export const VERSION = "0.4.0";

export const MODES = ["plan", "build", "edit", "yolo", "guarded", "auto"] as const;

/** Mode used when the caller omits one. ZCODE_MCP_DEFAULT_MODE lets the operator pick a safer default. */
export function defaultMode(): PermissionMode {
  const m = process.env.ZCODE_MCP_DEFAULT_MODE?.trim();
  if (!m) return "yolo";
  if (!(MODES as readonly string[]).includes(m)) {
    throw new ZcodeProtocolError(`invalid ZCODE_MCP_DEFAULT_MODE: ${m.slice(0, 24)} (want one of ${MODES.join("/")})`);
  }
  return m as PermissionMode;
}

/**
 * Optional workspace allowlist: ZCODE_MCP_ALLOWED_ROOTS is a PATH-style list of directories
 * (":"-separated on macOS). When set, every cwd must be one of them or inside one of them,
 * compared after resolving symlinks. Unset = any existing directory.
 */
export function allowedRoots(): string[] | null {
  const raw = process.env.ZCODE_MCP_ALLOWED_ROOTS?.trim();
  if (!raw) return null;
  const roots = raw
    .split(delimiter)
    .map((r) => r.trim())
    .filter(Boolean)
    .map((r) => {
      if (!isAbsolute(r)) throw new ZcodeProtocolError(`ZCODE_MCP_ALLOWED_ROOTS entries must be absolute: ${r}`);
      return realpathSync(r);
    });
  if (!roots.length) throw new ZcodeProtocolError("ZCODE_MCP_ALLOWED_ROOTS is set but lists no directories");
  return roots;
}

/** Validate a workspace directory: must exist, be a directory, and sit inside the allowlist. */
export function resolveCwd(input?: string): string {
  const raw = input?.trim() || process.env.ZCODE_DEFAULT_CWD || process.cwd();
  const abs = isAbsolute(raw) ? raw : resolve(process.cwd(), raw);
  if (!existsSync(abs)) throw new ZcodeProtocolError(`cwd is not an existing directory: ${raw}`);
  const real = realpathSync(abs);
  if (!statSync(real).isDirectory()) {
    throw new ZcodeProtocolError(`cwd is not an existing directory: ${raw}`);
  }
  const roots = allowedRoots();
  if (roots && !roots.some((root) => real === root || real.startsWith(root.endsWith(sep) ? root : root + sep))) {
    throw new ZcodeProtocolError(`cwd is outside ZCODE_MCP_ALLOWED_ROOTS: ${real}`);
  }
  return real;
}

const SESSION_ID_RE = /^sess_[A-Za-z0-9-]{1,128}$/;
const REASONING_RE = /^[a-z]{1,16}$/;

/** Session ids must match the zcode format before entering the protocol layer. */
export function assertSessionId(id: string): string {
  if (!SESSION_ID_RE.test(id)) {
    throw new ZcodeProtocolError(`invalid session_id (want sess_...): ${id.slice(0, 48)}`);
  }
  return id;
}

/** Strip control characters (except tab/newline) and clamp length; prompts are free text by design. */
export function sanitizeText(input: string, maxLen = 1_000_000): string {
  let cleaned = "";
  for (const ch of input) {
    const cp = ch.codePointAt(0) ?? 0;
    if (cp < 32 && cp !== 9 && cp !== 10) continue;
    if (cp === 127) continue;
    cleaned += ch;
    if (cleaned.length >= maxLen) break;
  }
  return cleaned;
}

/** Reasoning levels are a fixed vocabulary (low/high/max/...). */
export function assertReasoning(level: string): string {
  if (!REASONING_RE.test(level)) {
    throw new ZcodeProtocolError(`invalid reasoning_level: ${level.slice(0, 24)}`);
  }
  return level;
}

export function pickModel(models: AvailableModel[], requested?: string): { model: AvailableModel; reasoning: string } {
  if (!models.length) {
    throw new ZcodeProtocolError(
      "no models available — check that zcode is logged in (open the ZCode desktop app once, or set ZCODE_PROVIDER).",
    );
  }
  const want = (requested?.trim() || process.env.ZCODE_MODEL || "").toLowerCase();
  let model: AvailableModel | undefined;
  if (want) {
    model = models.find(
      (m) =>
        m.modelId.toLowerCase() === want ||
        `${m.providerId}/${m.modelId}`.toLowerCase() === want ||
        (m.label ?? "").toLowerCase() === want,
    );
    if (!model) {
      throw new ZcodeProtocolError(
        `model "${requested?.trim() || process.env.ZCODE_MODEL}" not available. Available: ${models.map((m) => m.modelId).join(", ")}`,
      );
    }
  } else {
    model = models.find((m) => m.modelId === "GLM-5.3") ?? models[0];
  }
  const reasoning = process.env.ZCODE_REASONING?.trim() || model.reasoning?.defaultLevel || "max";
  return { model, reasoning };
}

interface RunSummary {
  text: string;
  tools: string[];
  tokens?: { input?: number; output?: number };
  modelId?: string;
  providerId?: string;
}

function summarizeMessages(messages: SessionMessage[]): RunSummary {
  const tools: string[] = [];
  let tokens: { input?: number; output?: number } | undefined;
  let modelId: string | undefined;
  let providerId: string | undefined;
  const assistantText: string[] = [];
  for (const m of messages) {
    if (m.info.role !== "assistant") continue;
    modelId = m.info.modelId ?? modelId;
    providerId = m.info.providerId ?? providerId;
    for (const part of m.parts ?? []) {
      if (part.type === "text" && part.text?.trim()) assistantText.push(part.text.trim());
      const toolName = typeof part.tool === "string" ? part.tool : part.tool?.name;
      if (part.type === "tool" && toolName) tools.push(toolName);
      if (part.type === "step-finish" && part.tokens) {
        tokens = {
          input: (tokens?.input ?? 0) + (part.tokens.input ?? 0),
          output: (tokens?.output ?? 0) + (part.tokens.output ?? 0),
        };
      }
    }
  }
  const err = messages.find((m) => m.info.role === "assistant" && m.info.error)?.info.error;
  const text = assistantText.join("\n\n") || (err ? `assistant error: ${err.data?.message ?? err.data?.code}` : "");
  return { text, tools, tokens, modelId, providerId };
}

const cachedModels = new Map<string, AvailableModel[]>(); // cwd -> models

/** Model list for a workspace, from a short-lived read-only probe session (cached per cwd). */
export async function listModels(c: ZcodeProtocolClient, cwd: string, fresh = false): Promise<AvailableModel[]> {
  const cached = cachedModels.get(cwd);
  if (cached?.length && !fresh) return cached;
  const probe = await c.createSession(cwd, "plan");
  await c.disposeSession(probe.sessionId);
  cachedModels.set(cwd, probe.models);
  return probe.models;
}

export interface TaskOptions {
  prompt: string;
  cwd?: string;
  mode?: PermissionMode;
  model?: string;
  reasoningLevel?: string;
  sessionId?: string;
  timeoutMs?: number;
  log?: (msg: string) => void;
  /** Called with every app-server event of this task's session while the turn runs. */
  onEvent?: (params: any) => void;
  /** Called once the session exists, before the turn starts (lets a CLI stop it on Ctrl-C). */
  onSession?: (sessionId: string) => void;
}

export interface TaskResult {
  ok: boolean;
  text: string;
  sessionId: string;
  cwd: string;
  modelId: string;
  providerId: string;
  reasoningLevel: string;
  tools: string[];
  tokens?: { input?: number; output?: number };
  durationS: number;
  error?: { code?: string; message?: string };
}

/** Validate options, create or resume a session, run one turn, and summarize what it produced. */
export async function runTask(c: ZcodeProtocolClient, opts: TaskOptions): Promise<TaskResult> {
  const log = opts.log ?? (() => {});
  const cwd = resolveCwd(opts.cwd);
  const prompt = sanitizeText(opts.prompt);
  if (!prompt.trim()) throw new ZcodeProtocolError("prompt is empty");
  if (opts.mode && !(MODES as readonly string[]).includes(opts.mode)) {
    throw new ZcodeProtocolError(`invalid mode: ${String(opts.mode).slice(0, 24)} (want one of ${MODES.join("/")})`);
  }
  if (opts.timeoutMs !== undefined && !(Number.isInteger(opts.timeoutMs) && opts.timeoutMs >= 10_000 && opts.timeoutMs <= 3_600_000)) {
    throw new ZcodeProtocolError("timeout must be between 10 s and 1 h");
  }

  let sessionId: string;
  let models: AvailableModel[];
  if (opts.sessionId) {
    const resumeId = assertSessionId(opts.sessionId);
    log(`resuming session ${resumeId} in ${cwd}`);
    ({ sessionId } = await c.resumeSession(resumeId, cwd));
    // First call after a (server) restart has nothing cached: learn the model list from a probe.
    models = await listModels(c, cwd);
  } else {
    const mode = opts.mode ?? defaultMode();
    log(`creating ${mode} session in ${cwd}`);
    const created = await c.createSession(cwd, mode);
    sessionId = created.sessionId;
    models = created.models;
    cachedModels.set(cwd, models);
  }
  opts.onSession?.(sessionId);

  const { model, reasoning } = pickModel(models, opts.model);
  const level = assertReasoning(opts.reasoningLevel?.trim() || reasoning);

  const onEvent = opts.onEvent;
  const listener = onEvent
    ? (params: any) => {
        if ((params?.sessionId ?? params?.payload?.sessionId) === sessionId) onEvent(params);
      }
    : null;
  if (listener) c.on("session-event", listener);
  const started = Date.now();
  let result;
  try {
    result = await c.runTurn(sessionId, prompt, model, level, opts.timeoutMs ?? 600_000);
  } finally {
    if (listener) c.off("session-event", listener);
  }
  const durationS = Math.round((Date.now() - started) / 1000);

  const messages = await c.readMessages(sessionId);
  // Only messages produced by THIS turn (resumed sessions carry full history). app-server and
  // bridge share one clock, so no slack: a slack window used to pull the previous turn's final
  // answer into a quick follow-up's result.
  const summary = summarizeMessages(messages.filter((m) => (m.info.time?.created ?? 0) >= started));

  return {
    ok: result.ok,
    text: summary.text,
    sessionId,
    cwd,
    modelId: summary.modelId ?? model.modelId,
    providerId: summary.providerId ?? model.providerId,
    reasoningLevel: level,
    tools: summary.tools,
    tokens: summary.tokens,
    durationS,
    error: result.ok ? undefined : result.error,
  };
}

export function toolCountsLine(tools: string[]): string {
  const counts = new Map<string, number>();
  for (const t of tools) counts.set(t, (counts.get(t) ?? 0) + 1);
  return [...counts.entries()].map(([n, k]) => `${n}(${k})`).join(", ");
}

export interface SessionRow {
  id: string;
  updated?: number;
  dir: string;
  title: string;
}

/** Recent sessions of a workspace, newest first. */
export async function listSessionRows(c: ZcodeProtocolClient, cwd: string): Promise<SessionRow[]> {
  const sessions = await c.listSessions(cwd);
  return sessions
    .map((s: any) => {
      const updated = Number(s.timeUpdated ?? s.updatedAt ?? s.time_updated);
      return {
        id: String(s.sessionId ?? s.id ?? "?"),
        updated: Number.isFinite(updated) ? updated : undefined,
        dir: String(s.directory ?? s.workspace?.workspacePath ?? ""),
        title: String(s.title ?? "").slice(0, 80),
      };
    })
    .sort((a, b) => (b.updated ?? 0) - (a.updated ?? 0));
}

/** Health report lines shared by `zcode_check` and `zc check`. */
export async function checkLines(c: ZcodeProtocolClient, cwdInput?: string): Promise<{ ok: boolean; lines: string[] }> {
  const credPath = `${homedir()}/.zcode/v2/credentials.json`;
  const hasCred = existsSync(credPath);
  const preferred = process.env.ZCODE_PROVIDER ?? "account:bigmodel-individual-coding-plan";
  const cwd = resolveCwd(cwdInput);
  const models = await listModels(c, cwd, true);
  const ok = models.length > 0;
  return {
    ok,
    lines: [
      `binary: ${c.binaryPath}`,
      `credentials: ${hasCred ? `found (${credPath})` : "MISSING — log in via the ZCode desktop app"}`,
      `preferred_provider: ${preferred}`,
      `default_mode: ${defaultMode()}`,
      `allowed_roots: ${allowedRoots()?.join(", ") ?? "(any directory)"}`,
      `models: ${models.map((m) => m.modelId).join(", ") || "(none)"}`,
      `status: ${ok ? "ok" : "no models available"}`,
    ],
  };
}
