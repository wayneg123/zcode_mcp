#!/usr/bin/env node
/**
 * zcode-mcp — expose the zcode coding agent as MCP tools.
 *
 * Lets external agents (Codex, Claude Code, ...) delegate development work to a
 * locally installed zcode: the calling agent plans and reviews, zcode executes.
 * Transport: stdio. One zcode app-server child hosts all sessions.
 */
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { ZcodeProtocolClient, type PermissionMode } from "./protocol.js";
import { MODES, VERSION, checkLines, listSessionRows, resolveCwd, runTask, toolCountsLine, type TaskResult } from "./core.js";

const debug = process.env.ZCODE_MCP_DEBUG === "1";
const log = (msg: string) => {
  if (debug) process.stderr.write(`[zcode-mcp] ${msg}\n`);
};

let client: ZcodeProtocolClient | null = null;
let clientReady: Promise<ZcodeProtocolClient> | null = null;

async function getClient(): Promise<ZcodeProtocolClient> {
  if (clientReady) return clientReady;
  clientReady = (async () => {
    const c = new ZcodeProtocolClient(undefined, log);
    c.on("exit", () => {
      // Next call will boot a fresh app-server.
      client = null;
      clientReady = null;
    });
    await c.start();
    client = c;
    return c;
  })();
  try {
    return await clientReady;
  } catch (e) {
    clientReady = null;
    throw e;
  }
}

const MAX_OUTPUT_CHARS = 100_000;

function truncate(s: string): string {
  if (s.length <= MAX_OUTPUT_CHARS) return s;
  return `${s.slice(0, MAX_OUTPUT_CHARS)}\n...[truncated ${s.length - MAX_OUTPUT_CHARS} chars]`;
}

function metaBlock(r: TaskResult): string {
  const tools = toolCountsLine(r.tools);
  return [
    `session_id: ${r.sessionId}`,
    `model: ${r.modelId} (${r.providerId}), reasoning: ${r.reasoningLevel}`,
    tools ? `tools_used: ${tools}` : null,
    r.tokens ? `tokens: in=${r.tokens.input ?? "?"} out=${r.tokens.output ?? "?"}` : null,
    `duration: ${r.durationS}s`,
    `cwd: ${r.cwd}`,
  ]
    .filter(Boolean)
    .join("\n");
}

const server = new McpServer(
  { name: "zcode-mcp", version: VERSION },
  {
    instructions:
      "Delegate coding tasks to the zcode agent. The calling model should plan and break down work, then hand each concrete task to zcode_run with the project directory as cwd. Pass back the returned session_id to continue a conversation.",
  },
);

server.registerTool(
  "zcode_run",
  {
    title: "Run zcode agent",
    description:
      "Delegate a development task to the zcode coding agent. zcode works inside the given directory: it can read/edit files, run shell commands and git. Returns zcode's final answer plus a session_id that can be used to send follow-ups in the same conversation.",
    inputSchema: {
      prompt: z
        .string()
        .min(1)
        .max(1_000_000)
        .describe("Task instruction for zcode. Be concrete: what to change, where, and how to verify."),
      cwd: z
        .string()
        .optional()
        .describe("Absolute path of the project directory zcode should work in (required for any file work)."),
      mode: z
        .enum(MODES)
        .optional()
        .describe("Permission mode. yolo = no confirmations (default unless the server sets ZCODE_MCP_DEFAULT_MODE; suitable for headless delegation); guarded = policy-gated; plan = read-only analysis."),
      model: z.string().optional().describe("Model id, e.g. GLM-5.3 (default) or GLM-5.3-Flash."),
      reasoning_level: z.string().optional().describe("Reasoning effort: low | high | max (default max)."),
      session_id: z.string().optional().describe("Continue a previous zcode conversation (from an earlier zcode_run result)."),
      timeout_ms: z
        .number()
        .int()
        .min(10_000)
        .max(3_600_000)
        .optional()
        .describe("Turn timeout in ms (default 600000 = 10 min, max 3600000 = 1 h)."),
    },
  },
  async (args) => {
    try {
      // Validate the workspace before booting anything.
      resolveCwd(args.cwd);
      const c = await getClient();
      const r = await runTask(c, {
        prompt: args.prompt,
        cwd: args.cwd,
        mode: args.mode as PermissionMode | undefined,
        model: args.model,
        reasoningLevel: args.reasoning_level,
        sessionId: args.session_id,
        timeoutMs: args.timeout_ms,
        log,
      });
      if (!r.ok) {
        return {
          isError: true,
          content: [
            {
              type: "text" as const,
              text: truncate(
                `zcode turn FAILED: ${r.error?.code ?? ""} ${r.error?.message ?? "unknown error"}\n\n${r.text}\n\n---\n${metaBlock(r)}`,
              ),
            },
          ],
        };
      }
      return {
        content: [{ type: "text" as const, text: truncate(`${r.text || "(no textual reply)"}\n\n---\n${metaBlock(r)}`) }],
      };
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      return { isError: true, content: [{ type: "text" as const, text: `zcode_run error: ${msg}` }] };
    }
  },
);

server.registerTool(
  "zcode_check",
  {
    title: "Check zcode availability",
    description:
      "Report whether the zcode agent backend is reachable: binary path, stored credentials, available models after booting the app-server. Run this first when zcode_run fails.",
    inputSchema: {},
  },
  async () => {
    try {
      const { lines } = await checkLines(await getClient());
      return { content: [{ type: "text" as const, text: lines.join("\n") }] };
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      return { isError: true, content: [{ type: "text" as const, text: `zcode_check error: ${msg}` }] };
    }
  },
);

server.registerTool(
  "zcode_sessions",
  {
    title: "List zcode sessions",
    description: "List recent zcode sessions (id, title, directory) for a workspace, usable as session_id in zcode_run.",
    inputSchema: {
      cwd: z.string().optional().describe("Workspace directory to list sessions for (default: server cwd)."),
    },
  },
  async (args) => {
    try {
      const cwd = resolveCwd(args.cwd);
      const rows = await listSessionRows(await getClient(), cwd);
      const lines = rows.map((s) => `${s.id} | ${s.updated ?? ""} | ${s.dir} | ${s.title}`);
      return {
        content: [{ type: "text" as const, text: lines.length ? lines.join("\n") : `(no sessions found for ${cwd})` }],
      };
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      return { isError: true, content: [{ type: "text" as const, text: `zcode_sessions error: ${msg}` }] };
    }
  },
);

async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
  log("zcode-mcp ready (stdio)");
  process.on("SIGTERM", async () => {
    await client?.stop();
    process.exit(0);
  });
  process.on("SIGINT", async () => {
    await client?.stop();
    process.exit(0);
  });
}

main().catch((e) => {
  process.stderr.write(`fatal: ${e instanceof Error ? e.stack ?? e.message : String(e)}\n`);
  process.exit(1);
});
