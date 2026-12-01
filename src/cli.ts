#!/usr/bin/env node
/**
 * zc — run the local zcode agent from a terminal or a script.
 *
 * Same engine, credentials handling and safety checks as the MCP server (see core.ts); configured
 * through the same environment variables (ZCODE_MODEL, ZCODE_REASONING, ZCODE_MCP_ALLOWED_ROOTS,
 * ZCODE_MCP_DEFAULT_MODE, ZCODE_MCP_KEYCHAIN_CACHE, ...).
 *
 * stdout carries only zcode's answer (or one JSON object with --json); progress, metadata and
 * errors go to stderr, so `zc "..." > answer.md` and `zc --json ... | jq` both work.
 */
import { parseArgs } from "node:util";
import { ZcodeProtocolClient, type PermissionMode } from "./protocol.js";
import {
  MODES,
  VERSION,
  checkLines,
  listModels,
  listSessionRows,
  pickModel,
  resolveCwd,
  runTask,
  toolCountsLine,
  type TaskResult,
} from "./core.js";

const HELP = `zc ${VERSION} — delegate a task to the local zcode agent

Usage:
  zc [options] <prompt...>     run one task in the current directory
  cmd | zc [options] [text] -  "-" inserts stdin after the text (e.g. git diff | zc "review this:" -)
  zc check                     health check (binary, credentials, models)
  zc models                    list models and reasoning levels
  zc sessions                  list recent sessions of the directory

Options:
  -C, --cwd <dir>         work in <dir> instead of the current directory
  -m, --model <id>        model, e.g. GLM-5.4, GLM-5.3, GLM-5.3-Flash (default: $ZCODE_MODEL or GLM-5.3)
  -r, --reasoning <lvl>   low | high | max (default: $ZCODE_REASONING or the model's default)
      --mode <mode>       ${MODES.join(" | ")} (default: $ZCODE_MCP_DEFAULT_MODE or yolo)
  -s, --session <id>      continue session <id> (sess_...)
  -c, --continue          continue the most recent session of the directory
  -t, --timeout <sec>     turn timeout in seconds, 10..3600 (default 600)
  -p, --prompt <text>     prompt text (alternative to positional words)
      --json              print one JSON object on stdout
  -q, --quiet             no progress or summary on stderr
  -v, --verbose           debug log on stderr
  -h, --help              show this help
  -V, --version           show version

Exit status: 0 success, 1 task failed or error, 2 usage error, 130 interrupted.`;

class UsageError extends Error {}

const out = (s: string) => new Promise<void>((res) => process.stdout.write(s, () => res()));
const err = (s: string) => new Promise<void>((res) => process.stderr.write(s, () => res()));

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString("utf8");
}

function parse(argv: string[]) {
  try {
    return parseArgs({
      args: argv,
      allowPositionals: true,
      strict: true,
      options: {
        cwd: { type: "string", short: "C" },
        model: { type: "string", short: "m" },
        reasoning: { type: "string", short: "r" },
        mode: { type: "string" },
        session: { type: "string", short: "s" },
        continue: { type: "boolean", short: "c" },
        timeout: { type: "string", short: "t" },
        prompt: { type: "string", short: "p" },
        json: { type: "boolean" },
        quiet: { type: "boolean", short: "q" },
        verbose: { type: "boolean", short: "v" },
        help: { type: "boolean", short: "h" },
        version: { type: "boolean", short: "V" },
      },
    });
  } catch (e) {
    throw new UsageError(e instanceof Error ? e.message : String(e));
  }
}

/** One-line status on a TTY stderr: elapsed time and the last tool, redrawn in place. */
function progress(enabled: boolean) {
  const frames = "⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏";
  const t0 = Date.now();
  let last = "thinking";
  let i = 0;
  let timer: NodeJS.Timeout | null = null;
  const draw = () => {
    const s = Math.round((Date.now() - t0) / 1000);
    process.stderr.write(`\r\x1b[2K${frames[i++ % frames.length]} zcode · ${s}s · ${last}`);
  };
  return {
    start() {
      if (enabled) timer = setInterval(draw, 120);
    },
    event(p: any) {
      if (!enabled) return;
      const pl = p?.payload ?? {};
      if (p?.type === "tool.updated" && pl.kind === "started" && pl.toolName) {
        process.stderr.write(`\r\x1b[2K  · ${pl.toolName}\n`);
        last = pl.toolName;
      } else if (p?.type === "model.streaming") {
        last = pl.kind === "reasoning_delta" ? "thinking" : "writing";
      }
    },
    stop() {
      if (timer) clearInterval(timer);
      if (enabled) process.stderr.write("\r\x1b[2K");
    },
  };
}

function summaryLine(r: TaskResult): string {
  const parts = [`session ${r.sessionId}`, `${r.modelId}/${r.reasoningLevel}`];
  const tools = toolCountsLine(r.tools);
  if (tools) parts.push(tools);
  if (r.tokens) parts.push(`tokens in=${r.tokens.input ?? "?"} out=${r.tokens.output ?? "?"}`);
  parts.push(`${r.durationS}s`);
  return `── ${parts.join(" · ")}\n   continue: zc -s ${r.sessionId} "..."\n`;
}

async function main(): Promise<number> {
  const { values: o, positionals } = parse(process.argv.slice(2));
  if (o.help) return out(`${HELP}\n`).then(() => 0);
  if (o.version) return out(`${VERSION}\n`).then(() => 0);

  const log = o.verbose || process.env.ZCODE_MCP_DEBUG === "1" ? (m: string) => process.stderr.write(`[zc] ${m}\n`) : () => {};
  const sub = positionals.length === 1 && !o.prompt && ["check", "models", "sessions"].includes(positionals[0]) ? positionals[0] : null;

  // Collect the prompt before booting anything, so usage errors are instant.
  let prompt = "";
  if (!sub) {
    const useStdin = positionals.includes("-") || (!positionals.length && !o.prompt && !process.stdin.isTTY);
    const text = [o.prompt, ...positionals.filter((p) => p !== "-")].filter(Boolean).join(" ");
    const piped = useStdin ? await readStdin() : "";
    prompt = [text, piped].filter((s) => s && s.trim()).join("\n\n");
    if (!prompt.trim()) throw new UsageError("no prompt given (zc --help)");
    if (o.session && o.continue) throw new UsageError("use either --session or --continue, not both");
  }
  let timeoutMs: number | undefined;
  if (o.timeout !== undefined) {
    const sec = Number(o.timeout);
    if (!Number.isInteger(sec) || sec < 10 || sec > 3600) throw new UsageError("--timeout must be an integer between 10 and 3600 seconds");
    timeoutMs = sec * 1000;
  }
  if (o.mode !== undefined && !(MODES as readonly string[]).includes(o.mode)) {
    throw new UsageError(`--mode must be one of ${MODES.join(", ")}`);
  }
  const cwd = resolveCwd(o.cwd); // validates existence + allowlist before booting zcode

  const c = new ZcodeProtocolClient(undefined, log);
  let currentSession: string | null = null;
  let interrupted = false;
  const onSignal = (code: number) => async () => {
    if (interrupted) process.exit(code); // second Ctrl-C: leave now
    interrupted = true;
    await err("\r\x1b[2Kinterrupting: stopping the zcode turn…\n");
    if (currentSession) await c.stopTurn(currentSession);
    await c.stop();
    process.exit(code);
  };
  process.on("SIGINT", onSignal(130));
  process.on("SIGTERM", onSignal(143));

  try {
    await c.start();

    if (sub === "check") {
      const { ok, lines } = await checkLines(c, cwd);
      await (o.json ? out(`${JSON.stringify({ ok, lines })}\n`) : out(`${lines.join("\n")}\n`));
      return ok ? 0 : 1;
    }
    if (sub === "models") {
      const models = await listModels(c, cwd, true);
      const { model: def, reasoning } = pickModel(models);
      if (o.json) {
        await out(`${JSON.stringify(models.map((m) => ({ ...m, default: m === def })))}\n`);
      } else {
        const rows = models.map((m) => {
          const levels = (m.reasoning?.levels ?? []).map((l) => l.value).join("/") || "-";
          const mark = m === def ? `  ← default (${reasoning})` : "";
          return `${m.modelId.padEnd(16)} reasoning ${levels.padEnd(14)} context ${m.contextWindow ?? "?"}${mark}`;
        });
        await out(`${rows.join("\n")}\n`);
      }
      return 0;
    }
    if (sub === "sessions") {
      const rows = await listSessionRows(c, cwd);
      if (o.json) await out(`${JSON.stringify(rows)}\n`);
      else if (!rows.length) await err(`(no sessions in ${cwd})\n`);
      else {
        const fmt = (t?: number) => (t ? new Date(t).toLocaleString() : "?");
        await out(`${rows.map((s) => `${s.id}  ${fmt(s.updated)}  ${s.title}`).join("\n")}\n`);
      }
      return 0;
    }

    let sessionId = o.session;
    if (o.continue) {
      const latest = (await listSessionRows(c, cwd))[0];
      if (!latest) throw new Error(`no previous session in ${cwd}`);
      sessionId = latest.id;
    }

    const ui = progress(!o.quiet && !o.json && process.stderr.isTTY === true);
    ui.start();
    let r: TaskResult;
    try {
      r = await runTask(c, {
        prompt,
        cwd,
        mode: o.mode as PermissionMode | undefined,
        model: o.model,
        reasoningLevel: o.reasoning,
        sessionId,
        timeoutMs,
        log,
        onSession: (id) => (currentSession = id),
        onEvent: (p) => ui.event(p),
      });
    } finally {
      ui.stop();
    }

    if (o.json) {
      await out(
        `${JSON.stringify({
          ok: r.ok,
          text: r.text,
          session_id: r.sessionId,
          model: r.modelId,
          provider: r.providerId,
          reasoning: r.reasoningLevel,
          tools: r.tools,
          tokens: r.tokens ?? null,
          duration_s: r.durationS,
          cwd: r.cwd,
          error: r.error ?? null,
        })}\n`,
      );
    } else {
      if (r.text) await out(r.text.endsWith("\n") ? r.text : `${r.text}\n`);
      if (!r.ok) await err(`zc: turn failed: ${r.error?.code ?? ""} ${r.error?.message ?? "unknown error"}\n`);
      if (!o.quiet) await err(summaryLine(r));
    }
    return r.ok ? 0 : 1;
  } finally {
    await c.stop();
  }
}

main()
  .then((code) => process.exit(code))
  .catch(async (e) => {
    const msg = e instanceof Error ? e.message : String(e);
    const usage = e instanceof UsageError;
    if (process.argv.includes("--json") && !usage) await out(`${JSON.stringify({ ok: false, error: { message: msg } })}\n`);
    await err(`zc: ${msg}\n`);
    process.exit(usage ? 2 : 1);
  });
