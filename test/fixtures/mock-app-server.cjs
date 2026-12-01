// Minimal stand-in for `zcode app-server`, used by test/mock-app-server.test.mjs.
// Behaviour of session/send is selected by the prompt text:
//   wrong-sid          turn.completed for ANOTHER session at 300ms, for this one at 1500ms
//   send-error         session/send fails ("A prompt is already running")
//   slow               turn completes after 1500ms
//   headers:<provider> asks the host for provider runtime headers and echoes the answer
//   mode               replies with the permission mode the session was created with
//   echo:...           replies with the prompt itself
//   anything else      turn completes after 100ms
const out = (o) => process.stdout.write(JSON.stringify(o) + "\n");
let sessions = 0;
let serverReq = 0;
const replies = new Map(); // sessionId -> assistant text
const modes = new Map(); // sessionId -> mode from session/create
const waitingHost = new Map(); // server request id -> sessionId

const complete = (sessionId, delay) =>
  setTimeout(() => out({ method: "session/event", params: { sessionId, type: "turn.completed", payload: {} } }), delay);

out({ method: "startup/storageState", params: {} });

let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buf += chunk;
  let nl;
  while ((nl = buf.indexOf("\n")) >= 0) {
    const line = buf.slice(0, nl);
    buf = buf.slice(nl + 1);
    if (!line.trim()) continue;
    handle(JSON.parse(line));
  }
});

function handle(m) {
  if (m.method === undefined) {
    // Host's answer to one of our server->client requests.
    const sid = waitingHost.get(m.id);
    if (sid) {
      waitingHost.delete(m.id);
      replies.set(sid, JSON.stringify(m.result));
      complete(sid, 10);
    }
    return;
  }
  const p = m.params ?? {};
  switch (m.method) {
    case "session/create":
      modes.set(`sess_mock-${sessions + 1}`, p.mode);
      return out({
        id: m.id,
        result: {
          session: { sessionId: `sess_mock-${++sessions}` },
          settings: { model: { available: [{ ref: { providerId: "account:mock", modelId: "GLM-5.3" } }] } },
        },
      });
    case "session/send": {
      const content = String(p.content ?? "");
      if (content === "send-error") {
        return out({ id: m.id, error: { code: "busy", message: "A prompt is already running" } });
      }
      out({ id: m.id, result: {} });
      if (content === "wrong-sid") {
        setTimeout(() => out({ method: "session/event",
          params: { sessionId: "sess_some-other-session", type: "turn.completed", payload: {} } }), 300);
        complete(p.sessionId, 1500);
      } else if (content.startsWith("echo:")) {
        replies.set(p.sessionId, content);
        complete(p.sessionId, 10);
      } else if (content === "mode") {
        replies.set(p.sessionId, String(modes.get(p.sessionId)));
        complete(p.sessionId, 10);
      } else if (content === "slow") {
        complete(p.sessionId, 1500);
      } else if (content.startsWith("headers:")) {
        const id = `srv-${++serverReq}`;
        waitingHost.set(id, p.sessionId);
        out({ id, method: "interaction/requestProviderRuntimeHeaders",
          params: { providerId: content.slice("headers:".length), modelId: "GLM-5.3" } });
      } else {
        complete(p.sessionId, 100);
      }
      return;
    }
    case "session/messages": {
      const text = replies.get(p.sessionId) ?? "done";
      // Both tool-part shapes: zcode >= 4 (string) and older builds ({ name }).
      const toolParts = [{ type: "tool", tool: "Read" }, { type: "tool", tool: { name: "Bash" } }, { type: "tool", tool: "Read" }];
      return out({ id: m.id, result: { messages: [
        // An answer from an earlier turn, finished shortly before this one started.
        { info: { role: "assistant", time: { created: Date.now() - 3_000 } }, parts: [{ type: "text", text: "STALE-PREVIOUS-TURN" }] },
        { info: { role: "assistant", time: { created: Date.now() } }, parts: [...toolParts, { type: "text", text }] },
      ] } });
    }
    default:
      return out({ id: m.id, result: {} });
  }
}
