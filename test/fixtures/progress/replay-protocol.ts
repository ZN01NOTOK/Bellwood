// Invariant: at most one agent-to-client JSON-RPC request is in flight at a time, and each reply is logged before the next frame or turn completion is emitted.

export type JsonRpcId = string | number;

export interface JsonRpcRequestFrame {
  jsonrpc?: string;
  id: JsonRpcId;
  method: string;
  params?: unknown;
}

export interface JsonRpcReplyFrame {
  jsonrpc?: string;
  id?: JsonRpcId | null;
  result?: unknown;
  error?: unknown;
}

export interface AcpTurnReplayerDeps {
  send: (frame: unknown) => void;
  onReplyLogged: (reply: JsonRpcReplyFrame) => void;
}

export interface AcpTurnReplayer {
  /**
   * Precondition: no earlier replayTurn call on this controller is still pending.
   * Postcondition: emits notifications immediately, awaits each agent JSON-RPC request's matching reply (logging it via onReplyLogged first) before continuing, and resolves only after all frames and replies finish.
   */
  replayTurn: (frames: readonly unknown[]) => Promise<void>;
  /**
   * Precondition: reply is a parsed JSON-RPC response line received from the client.
   * Postcondition: logs the reply via onReplyLogged and resolves the matching in-flight request waiter when its id matches.
   */
  onClientReply: (reply: JsonRpcReplyFrame) => void;
  /**
   * Postcondition: rejects any pending replayTurn waiter immediately so process shutdown never hangs.
   */
  abort: (reason?: Error) => void;
}

export function isAgentJsonRpcRequest(frame: unknown): frame is JsonRpcRequestFrame {
  return typeof frame === "object" && frame !== null &&
    "method" in frame && typeof frame.method === "string" && frame.method.length > 0 &&
    "id" in frame && (typeof frame.id === "string" || Number.isFinite(frame.id));
}

export function createAcpTurnReplayer({ send, onReplyLogged }: AcpTurnReplayerDeps): AcpTurnReplayer {
  let pending: { id: JsonRpcId; resolve: () => void; reject: (reason: Error) => void } | undefined;
  let aborted: Error | undefined;
  return {
    async replayTurn(frames) {
      for (const frame of frames) {
        if (aborted) throw aborted;
        if (isAgentJsonRpcRequest(frame)) {
          await new Promise<void>((resolve, reject) => {
            pending = { id: frame.id, resolve, reject };
            send(frame);
          });
        } else if (typeof frame === "object" && frame !== null && "method" in frame) {
          send(frame);
        }
      }
      if (aborted) throw aborted;
    },
    onClientReply(reply) {
      onReplyLogged(reply);
      if (pending && reply.id === pending.id) {
        pending.resolve();
        pending = undefined;
      }
    },
    abort(reason = new Error("Replay aborted")) {
      aborted = reason;
      pending?.reject(reason);
      pending = undefined;
    },
  };
}
