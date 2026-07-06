import { describe, it, expect, afterEach } from "vitest";
import { createMcpBridge } from "../src/core";
import type { JsonRpcRequest, JsonRpcResponse, Transport, WebMcpTool } from "../src/types";

// A minimal modelContext so the bridge can intercept registerTool.
function installModelContext() {
  const registered: WebMcpTool[] = [];
  const nav = navigator as unknown as { modelContext?: unknown };
  const prev = nav.modelContext;
  nav.modelContext = {
    registerTool(tool: WebMcpTool) {
      registered.push(tool);
      return { unregister() {} };
    },
  };
  return {
    registered,
    original: (nav.modelContext as { registerTool: unknown }).registerTool,
    restore() {
      nav.modelContext = prev;
    },
  };
}

let cleanup: null | (() => void) = null;
afterEach(() => {
  cleanup?.();
  cleanup = null;
});

const req = (method: string, params?: unknown, id: JsonRpcRequest["id"] = 1): JsonRpcRequest => ({
  jsonrpc: "2.0",
  id,
  method,
  params,
});

const searchTool: WebMcpTool = {
  name: "search_hotels",
  description: "Search hotels",
  inputSchema: { type: "object", properties: { city: { type: "string" } }, required: ["city"] },
  execute: (a) => JSON.stringify({ ok: a }),
};

describe("initialize", () => {
  it("returns capabilities.tools and serverInfo, echoing the id", async () => {
    const bridge = createMcpBridge({ serverInfo: { name: "my-server", version: "1.2.3" } });
    cleanup = () => bridge.close();
    const res = await bridge.handle(req("initialize", {}, 42));
    expect(res.id).toBe(42);
    const result = res.result as {
      protocolVersion: string;
      capabilities: { tools: unknown };
      serverInfo: { name: string; version: string };
    };
    expect(result.capabilities.tools).toEqual({});
    expect(result.serverInfo).toEqual({ name: "my-server", version: "1.2.3" });
    expect(result.protocolVersion).toBe("2025-06-18");
  });
});

describe("ping", () => {
  it("returns {}", async () => {
    const bridge = createMcpBridge();
    cleanup = () => bridge.close();
    const res = await bridge.handle(req("ping"));
    expect(res.result).toEqual({});
  });
});

describe("tools/list", () => {
  it("lists seeded tools and tools registered after creation", async () => {
    const ctx = installModelContext();
    const bridge = createMcpBridge({ tools: [searchTool] });
    cleanup = () => {
      bridge.close();
      ctx.restore();
    };

    // Register a tool through the page's modelContext AFTER creation.
    (navigator as unknown as { modelContext: { registerTool: (t: WebMcpTool) => unknown } }).modelContext.registerTool({
      name: "book_hotel",
      execute: () => "booked",
    });

    const res = await bridge.handle(req("tools/list"));
    const tools = (res.result as { tools: Array<{ name: string; inputSchema: unknown }> }).tools;
    const byName = Object.fromEntries(tools.map((t) => [t.name, t]));
    expect(Object.keys(byName).sort()).toEqual(["book_hotel", "search_hotels"]);
    // seeded tool keeps its schema
    expect(byName.search_hotels.inputSchema).toEqual(searchTool.inputSchema);
    // schema-less tool defaults to { type: "object" }
    expect(byName.book_hotel.inputSchema).toEqual({ type: "object" });
  });
});

describe("tools/call", () => {
  it("wraps a string result as text content", async () => {
    const bridge = createMcpBridge({ tools: [{ name: "echo", execute: (a) => `got ${JSON.stringify(a)}` }] });
    cleanup = () => bridge.close();
    const res = await bridge.handle(req("tools/call", { name: "echo", arguments: { x: 1 } }));
    expect(res.result).toEqual({ content: [{ type: "text", text: `got {"x":1}` }], isError: false });
  });

  it("JSON.stringifies a non-string result", async () => {
    const bridge = createMcpBridge({ tools: [{ name: "obj", execute: () => ({ a: 1 }) }] });
    cleanup = () => bridge.close();
    const res = await bridge.handle(req("tools/call", { name: "obj", arguments: {} }));
    expect(res.result).toEqual({ content: [{ type: "text", text: `{"a":1}` }], isError: false });
  });

  it("awaits async tools", async () => {
    const bridge = createMcpBridge({ tools: [{ name: "slow", execute: async () => "done" }] });
    cleanup = () => bridge.close();
    const res = await bridge.handle(req("tools/call", { name: "slow", arguments: {} }));
    expect(res.result).toEqual({ content: [{ type: "text", text: "done" }], isError: false });
  });

  it("unknown tool → error -32602", async () => {
    const bridge = createMcpBridge();
    cleanup = () => bridge.close();
    const res = await bridge.handle(req("tools/call", { name: "nope", arguments: {} }));
    expect(res.error?.code).toBe(-32602);
    expect(res.error?.message).toMatch(/Unknown tool: nope/);
    expect(res.result).toBeUndefined();
  });

  it("execute throwing → isError:true with the message", async () => {
    const bridge = createMcpBridge({
      tools: [{ name: "boom", execute: () => { throw new Error("kaboom"); } }],
    });
    cleanup = () => bridge.close();
    const res = await bridge.handle(req("tools/call", { name: "boom", arguments: {} }));
    expect(res.result).toEqual({ content: [{ type: "text", text: "kaboom" }], isError: true });
  });
});

describe("unknown method", () => {
  it("returns error -32601", async () => {
    const bridge = createMcpBridge();
    cleanup = () => bridge.close();
    const res = await bridge.handle(req("frobnicate"));
    expect(res.error?.code).toBe(-32601);
    expect(res.error?.message).toMatch(/Method not found: frobnicate/);
  });
});

describe("transport", () => {
  it("round-trips a request and stays silent for notifications", async () => {
    let handler: ((msg: JsonRpcRequest) => void) | null = null;
    const sent: JsonRpcResponse[] = [];
    const transport: Transport = {
      send: (msg) => sent.push(msg),
      onMessage: (h) => { handler = h; },
    };

    const bridge = createMcpBridge({ tools: [searchTool], transport });
    cleanup = () => bridge.close();
    expect(handler).toBeTypeOf("function");

    // A request with an id → response is sent.
    handler!(req("tools/list", {}, 7));
    await new Promise((r) => setTimeout(r, 0));
    expect(sent).toHaveLength(1);
    expect(sent[0].id).toBe(7);
    expect((sent[0].result as { tools: unknown[] }).tools).toHaveLength(1);

    // A notification (no id) → nothing sent.
    handler!({ jsonrpc: "2.0", method: "tools/list" });
    await new Promise((r) => setTimeout(r, 0));
    expect(sent).toHaveLength(1);
  });
});

describe("close", () => {
  it("restores the original registerTool", () => {
    const ctx = installModelContext();
    const originalRef = (navigator as unknown as { modelContext: { registerTool: unknown } }).modelContext.registerTool;
    const bridge = createMcpBridge();
    cleanup = () => ctx.restore();
    // patched now
    expect((navigator as unknown as { modelContext: { registerTool: unknown } }).modelContext.registerTool).not.toBe(originalRef);
    bridge.close();
    expect((navigator as unknown as { modelContext: { registerTool: unknown } }).modelContext.registerTool).toBe(originalRef);
  });
});
