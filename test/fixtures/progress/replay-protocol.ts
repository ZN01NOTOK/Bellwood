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

/**
 * Postcondition: returns true only when frame is a non-null JSON-RPC object with a non-empty string method and a finite numeric or string id.
 */
export function isAgentJsonRpcRequest(frame: unknown): frame is JsonRpcRequestFrame {
  void frame;
  throw new Error("Not implemented");
}

/**
 * Postcondition: creates a stateful causal turn replayer enforcing one in-flight agent JSON-RPC request at a time.
 */
export function createAcpTurnReplayer(deps: AcpTurnReplayerDeps): AcpTurnReplayer {
  void deps;
  throw new Error("Not implemented");
}
