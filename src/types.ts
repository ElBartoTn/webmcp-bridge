/** Public types for @mcptrail/webmcp-bridge. */

export interface WebMcpTool {
  name: string;
  description?: string;
  inputSchema?: unknown;
  annotations?: { readOnlyHint?: boolean; [k: string]: unknown };
  execute: (args: unknown) => unknown;
}

export interface JsonRpcRequest {
  jsonrpc: "2.0";
  id?: string | number | null;
  method: string;
  params?: unknown;
}

export interface JsonRpcResponse {
  jsonrpc: "2.0";
  id: string | number | null;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

export interface Transport {
  send(msg: JsonRpcResponse): void;
  onMessage(handler: (msg: JsonRpcRequest) => void): void;
}

export interface ServerInfo {
  name: string;
  version: string;
}

export interface CreateMcpBridgeOptions {
  tools?: WebMcpTool[];
  target?: unknown;
  serverInfo?: ServerInfo;
  transport?: Transport;
  protocolVersion?: string;
}

export interface McpBridge {
  /** Handle a single JSON-RPC request and produce a response. */
  handle(req: JsonRpcRequest): Promise<JsonRpcResponse>;
  /** Every registered tool. */
  tools(): WebMcpTool[];
  /** Register an additional tool. */
  register(tool: WebMcpTool): void;
  /** Restore any patched modelContext.registerTool. */
  close(): void;
}
