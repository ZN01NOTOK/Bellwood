import { appendFileSync, readFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { createAcpTurnReplayer, type JsonRpcId } from "./replay-protocol.ts";

interface ReplayFrame {
  method?: string;
  type?: string;
  event?: string;
  params?: { sessionId?: string; threadId?: string; turn?: unknown };
}

interface ReplayConfig {
  frames: ReplayFrame[];
  nextFrames?: ReplayFrame[];
  vendor: string;
  launchEnv: string[];
}

const { frames, nextFrames, vendor, launchEnv } = JSON.parse(readFileSync(process.env.PROGRESS_REPLAY!, "utf8")) as ReplayConfig;
const log = (entry: unknown) => appendFileSync(process.env.PROGRESS_LOG!, JSON.stringify(entry) + "\n");
log({ argv: process.argv.slice(2), env: Object.fromEntries(launchEnv.map((name) => [name, process.env[name]])) });

const send = (obj: unknown) => process.stdout.write(JSON.stringify(obj) + "\n");
let turn = 0;
const currentFrames = () => turn > 0 && nextFrames !== undefined ? nextFrames : frames;
const replay = () => {
  currentFrames().filter((frame) => frame.method || frame.type || frame.event).forEach(send);
  turn++;
};
const acpId = frames.find((frame) => frame.method === "session/update")?.params?.sessionId;
const codexTurn = frames.find((frame) => frame.method === "turn/started")?.params;
const reply = (msg: { id?: JsonRpcId }, result: unknown) => send({ jsonrpc: "2.0", id: msg.id, result });

if (vendor === "claude") send({ type: "system", subtype: "init", tools: [] });

const acp = createAcpTurnReplayer({ send, onReplyLogged: (reply) => log({ reply }) });
const input = createInterface({ input: process.stdin });
const inputClosed = new Error("Replay input closed");
input.once("close", () => acp.abort(inputClosed));

async function replayAcpPrompt(msg: { id?: JsonRpcId }) {
  try {
    await acp.replayTurn(currentFrames());
    turn++;
    reply(msg, { stopReason: "end_turn" });
  } catch (error) {
    if (error !== inputClosed) throw error;
  }
}

input.on("line", (line) => {
  const msg = JSON.parse(line);
  if (vendor === "claude") {
    if (msg.type === "user") replay();
    return;
  }
  if (vendor === "pi") {
    if (!msg.id) return;
    send({ type: "response", id: msg.id, command: msg.type, success: true, data: {} });
    if (msg.type === "prompt") {
      replay();
      send({ type: "agent_settled", aborted: false });
    }
    return;
  }
  if (vendor === "codex") {
    if (msg.method === "thread/start") reply(msg, { thread: { id: codexTurn?.threadId } });
    else if (msg.method === "turn/start") {
      reply(msg, { turn: currentFrames().find((frame) => frame.method === "turn/started")?.params?.turn });
      replay();
    } else if (msg.id !== undefined) reply(msg, {});
    return;
  }
  if (!msg.method) {
    acp.onClientReply(msg);
    return;
  }
  switch (msg.method) {
    case "initialize":
      reply(msg, { protocolVersion: 1, agentCapabilities: {}, authMethods: [] });
      break;
    case "session/new":
      reply(msg, {
        sessionId: acpId,
        ...(vendor === "agy"
          ? {
              configOptions: [
                {
                  id: "model",
                  name: "Model",
                  category: "model",
                  type: "select",
                  currentValue: "gemini-4-argon",
                  options: [
                    { value: "gemini-4-argon", name: "Gemini 4 Argon" },
                    { value: "gemini-3.8-flash", name: "Gemini 3.8 Flash" },
                  ],
                },
                {
                  id: "thought_level",
                  name: "Thinking Level",
                  category: "thought_level",
                  type: "select",
                  currentValue: "medium",
                  options: [
                    { value: "low", name: "Low" },
                    { value: "medium", name: "Medium" },
                    { value: "high", name: "High" },
                  ],
                },
              ],
            }
          : {}),
      });
      break;
    case "session/prompt":
      void replayAcpPrompt(msg);
      break;
    default:
      if (msg.id !== undefined) reply(msg, {});
  }
});
