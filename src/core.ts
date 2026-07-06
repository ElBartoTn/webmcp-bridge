import type {
  WebMcpTool,
  JsonRpcRequest,
  JsonRpcResponse,
  ServerInfo,
  CreateMcpBridgeOptions,
  McpBridge,
} from "./types";

// ---------------------------------------------------------------------------
// An in-page MCP server backed by the page's registered WebMCP tools.
// Implements initialize / tools/list / tools/call / ping over a pluggable
// transport.
// ---------------------------------------------------------------------------

const DEFAULT_PROTOCOL_VERSION = "2025-06-18";
const DEFAULT_SERVER_INFO: ServerInfo = { name: "webmcp-bridge", version: "0.1.0" };

interface ModelContextLike {
  registerTool?: (tool: WebMcpTool) => unknown;
  [k: string]: unknown;
}

function isThenable(v: unknown): v is Promise<unknown> {
  return !!v && (typeof v === "object" || typeof v === "function") && typeof (v as { then?: unknown }).then === "function";
}

function ok(id: JsonRpcRequest["id"], result: unknown): JsonRpcResponse {
  return { jsonrpc: "2.0", id: id ?? null, result };
}

function fail(id: JsonRpcRequest["id"], code: number, message: string, data?: unknown): JsonRpcResponse {
  return { jsonrpc: "2.0", id: id ?? null, error: data === undefined ? { code, message } : { code, message, data } };
}

export function createMcpBridge(options: CreateMcpBridgeOptions = {}): McpBridge {
  const registry = new Map<string, WebMcpTool>();
  for (const t of options.tools ?? []) registry.set(t.name, t);

  const protocolVersion = options.protocolVersion ?? DEFAULT_PROTOCOL_VERSION;
  const serverInfo = options.serverInfo ?? DEFAULT_SERVER_INFO;

  // --- Intercept modelContext.registerTool so page-registered tools land in
  // the registry too. Guard against double-patching; keep the exact original.
  const mc = resolveModelContext(options.target);
  let restore: (() => void) | null = null;
  if (mc && typeof mc.registerTool === "function") {
    const original = mc.registerTool;
    const PATCHED = "__webmcpBridgePatched" as const;
    if (!(original as { [PATCHED]?: boolean })[PATCHED]) {
      const patched = function (this: unknown, tool: WebMcpTool) {
        if (tool && typeof tool.name === "string") registry.set(tool.name, tool);
        return original.call(this, tool);
      } as typeof original & { [PATCHED]?: boolean };
      patched[PATCHED] = true;
      mc.registerTool = patched;
      restore = () => {
        if (mc.registerTool === patched) mc.registerTool = original;
      };
    }
  }

  async function handle(req: JsonRpcRequest): Promise<JsonRpcResponse> {
    const id = req.id ?? null;
    switch (req.method) {
      case "initialize":
        return ok(id, { protocolVersion, capabilities: { tools: {} }, serverInfo });

      case "ping":
        return ok(id, {});

      case "tools/list":
        return ok(id, {
          tools: [...registry.values()].map((t) => ({
            name: t.name,
            description: t.description,
            inputSchema: t.inputSchema ?? { type: "object" },
          })),
        });

      case "tools/call": {
        const params = (req.params ?? {}) as { name?: string; arguments?: unknown };
        const name = params.name ?? "";
        const tool = registry.get(name);
        if (!tool) return fail(id, -32602, `Unknown tool: ${name}`);
        try {
          let result = tool.execute(params.arguments);
          if (isThenable(result)) result = await result;
          const text = typeof result === "string" ? result : JSON.stringify(result);
          return ok(id, { content: [{ type: "text", text }], isError: false });
        } catch (err) {
          const message = (err as { message?: unknown })?.message;
          const text = String(message ?? err);
          return ok(id, { content: [{ type: "text", text }], isError: true });
        }
      }

      default:
        return fail(id, -32601, `Method not found: ${req.method}`);
    }
  }

  // --- Wire the transport, if any. Never `send` for id-less (notification)
  // requests, but still process them.
  if (options.transport) {
    const transport = options.transport;
    transport.onMessage(async (req) => {
      const res = await handle(req);
      if (req.id !== undefined && req.id !== null) transport.send(res);
    });
  }

  return {
    handle,
    tools: () => [...registry.values()],
    register: (tool) => {
      registry.set(tool.name, tool);
    },
    close: () => {
      restore?.();
      restore = null;
    },
  };
}

function resolveModelContext(target: unknown): ModelContextLike | null {
  const src =
    target ??
    (typeof navigator !== "undefined" ? (navigator as unknown) : undefined);
  if (!src || typeof src !== "object") return null;
  const mc = (src as { modelContext?: unknown }).modelContext;
  if (!mc || typeof mc !== "object") return null;
  return mc as ModelContextLike;
}
