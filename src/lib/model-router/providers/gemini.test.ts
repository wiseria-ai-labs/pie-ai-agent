import { describe, it, expect, vi } from "vitest";
import { streamChat, _toGeminiContentsForTest } from "./gemini";
import type { ModelConfig } from "@/lib/model-router";
import type { AgentMessage } from "@/lib/model-router/types";

describe("Gemini wire converter", () => {
  it("text-only user message → contents[].parts[{text}]", () => {
    const msgs: AgentMessage[] = [{ role: "user", content: "hi" }];
    const wire = _toGeminiContentsForTest(msgs);
    expect(wire).toEqual([{ role: "user", parts: [{ text: "hi" }] }]);
  });

  it("user with image block → parts has inline_data", () => {
    const msgs: AgentMessage[] = [
      {
        role: "user",
        content: [
          { type: "image", source: { type: "base64", mediaType: "image/png", data: "BASE64" } },
          { type: "text", text: "what's this?" },
        ],
      },
    ];
    const wire = _toGeminiContentsForTest(msgs);
    expect(wire[0].role).toBe("user");
    expect(wire[0].parts).toContainEqual({ inline_data: { mime_type: "image/png", data: "BASE64" } });
    expect(wire[0].parts).toContainEqual({ text: "what's this?" });
  });

  it("system message becomes systemInstruction at top level (separate from contents)", () => {
    // Verified at the streamChat level by checking request body shape; here we
    // just confirm the converter strips system from contents[].
    const msgs: AgentMessage[] = [
      { role: "system", content: "You are Pie." },
      { role: "user", content: "hi" },
    ];
    const wire = _toGeminiContentsForTest(msgs);
    expect((wire as { role: string }[]).find((c) => c.role === "system")).toBeUndefined();
    expect(wire).toContainEqual({ role: "user", parts: [{ text: "hi" }] });
  });

  it("assistant tool_use → functionCall part with id, name, args", () => {
    const msgs: AgentMessage[] = [
      {
        role: "assistant",
        content: [
          { type: "tool_use", id: "call_xyz", name: "read_page", input: { url: "https://example.com" } },
        ],
      },
    ];
    const wire = _toGeminiContentsForTest(msgs);
    expect(wire).toEqual([
      { role: "model", parts: [{ functionCall: { name: "read_page", args: { url: "https://example.com" } }, thoughtSignature: "skip_thought_signature_validator" }] },
    ]);
  });

  it("tool_result → role:'function' content with functionResponse.name resolved from prior tool_use", () => {
    const msgs: AgentMessage[] = [
      {
        role: "assistant",
        content: [
          { type: "tool_use", id: "call_42", name: "search_tabs", input: { q: "github" } },
        ],
      },
      {
        role: "user",
        content: [
          { type: "tool_result", toolUseId: "call_42", content: '{"matches":3}' },
        ],
      },
    ];
    const wire = _toGeminiContentsForTest(msgs);
    // assistant becomes role:"model" + functionCall part (covered by previous test)
    // tool_result becomes role:"function" with name="search_tabs" (the function name, NOT the call id)
    expect(wire).toContainEqual({
      role: "function",
      parts: [{ functionResponse: { name: "search_tabs", response: { content: '{"matches":3}' } } }],
    });
  });

  it("orphan tool_result (no matching tool_use in history) falls back to using toolUseId as name", () => {
    const msgs: AgentMessage[] = [
      {
        role: "user",
        content: [{ type: "tool_result", toolUseId: "orphan_id", content: "ok" }],
      },
    ];
    const wire = _toGeminiContentsForTest(msgs);
    expect(wire).toContainEqual({
      role: "function",
      parts: [{ functionResponse: { name: "orphan_id", response: { content: "ok" } } }],
    });
  });

  it("drops remote_tool blocks without throwing", () => {
    const msgs: AgentMessage[] = [
      {
        role: "assistant",
        content: [
          { type: "text", text: "hi" },
          {
            type: "remote_tool",
            callId: "c1",
            name: "web_search",
            args: "{}",
            output: "ok",
            wire: "responses",
            item: { type: "web_search_call" },
          },
        ],
      },
    ];
    const wire = _toGeminiContentsForTest(msgs);
    expect(wire).toEqual([{ role: "model", parts: [{ text: "hi" }] }]);
  });
});

describe("Gemini streamChat", () => {
  it("hits streamGenerateContent endpoint with key in URL query", async () => {
    const body = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(new TextEncoder().encode(
          'data: {"candidates":[{"content":{"parts":[{"text":"hello"}]},"finishReason":"STOP"}]}\n\n',
        ));
        c.close();
      },
    });
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } }),
    );
    const config: ModelConfig = {
      provider: "gemini",
      model: "gemini-2.0-flash",
      apiKey: "AIza-key",
      baseUrl: "https://generativelanguage.googleapis.com",
    };
    const events: { type: string }[] = [];
    for await (const ev of streamChat(config, [{ role: "user", content: "hi" }])) events.push(ev as { type: string });
    expect(fetchMock).toHaveBeenCalled();
    const url = fetchMock.mock.calls[0]![0] as string;
    expect(url).toContain("/v1beta/models/gemini-2.0-flash:streamGenerateContent");
    expect(url).toContain("alt=sse");
    expect(url).toContain("key=AIza-key");
    expect(events.find((e) => e.type === "text-delta")).toBeDefined();
    expect(events.find((e) => e.type === "done")).toBeDefined();
    fetchMock.mockRestore();
  });

  it("maps cachedContentTokenCount into done usage cache fields", async () => {
    const body = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(new TextEncoder().encode(
          'data: {"candidates":[{"content":{"parts":[{"text":"hi"}]},"finishReason":"STOP"}],"usageMetadata":{"promptTokenCount":1000,"candidatesTokenCount":5,"cachedContentTokenCount":800}}\n\n',
        ));
        c.close();
      },
    });
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } }),
    );
    const config: ModelConfig = {
      provider: "gemini",
      model: "gemini-2.0-flash",
      apiKey: "AIza-key",
      baseUrl: "https://generativelanguage.googleapis.com",
    };
    let done: unknown;
    for await (const ev of streamChat(config, [{ role: "user", content: "hi" }])) {
      if (ev.type === "done") done = ev;
    }
    expect(done).toMatchObject({
      usage: {
        inputTokens: 1000,
        outputTokens: 5,
        cachedTokens: 800,
        promptTotalTokens: 1000,
      },
    });
    fetchMock.mockRestore();
  });
});

describe("Gemini native: schema, thought signatures, parallel results, ids", () => {
  it("strips additionalProperties/$schema but keeps a property literally named additionalProperties", async () => {
    const { _toGeminiToolsForTest } = await import("./gemini");
    const out = _toGeminiToolsForTest([{
      name: "t", description: "d",
      parameters: {
        $schema: "x", type: "object", additionalProperties: false,
        properties: {
          additionalProperties: { type: "string" },
          nested: { type: "object", additionalProperties: false, properties: { a: { type: "string" } } },
          list: { type: "array", items: { type: "object", additionalProperties: false } },
        },
      },
    }] as any);
    const p = out.function_declarations[0].parameters as any;
    expect(p.$schema).toBeUndefined();
    expect(p.additionalProperties).toBeUndefined();
    expect(p.properties.additionalProperties).toEqual({ type: "string" });
    expect(p.properties.nested.additionalProperties).toBeUndefined();
    expect(p.properties.list.items.additionalProperties).toBeUndefined();
    expect(JSON.stringify(p)).not.toContain('"additionalProperties":false');
  });

  it("echoes real signatures, signs only the first unsigned call, merges parallel results", () => {
    const msgs = [
      { role: "assistant", content: [
        { type: "tool_use", id: "a", name: "click", input: {} },
        { type: "tool_use", id: "b", name: "read", input: {} },
      ] },
      { role: "user", content: [
        { type: "tool_result", toolUseId: "a", content: "ok-a" },
        { type: "tool_result", toolUseId: "b", content: "ok-b" },
      ] },
      { role: "assistant", content: [
        { type: "tool_use", id: "c", name: "click", input: {}, thoughtSignature: "REAL" },
      ] },
    ] as any;
    const wire = _toGeminiContentsForTest(msgs) as any[];
    expect(wire[0].parts[0].thoughtSignature).toBe("skip_thought_signature_validator");
    expect(wire[0].parts[1].thoughtSignature).toBeUndefined();
    expect(wire[1]).toEqual({ role: "function", parts: [
      { functionResponse: { name: "click", response: { content: "ok-a" } } },
      { functionResponse: { name: "read", response: { content: "ok-b" } } },
    ] });
    expect(wire[2].parts[0].thoughtSignature).toBe("REAL");
  });

  it("stream: captures thoughtSignature and generates ids unique across calls", async () => {
    const { streamChat } = await import("./gemini");
    const chunk = { candidates: [{ content: { parts: [
      { functionCall: { name: "click", args: { ref: "e1" } }, thoughtSignature: "SIG" },
    ] }, finishReason: "STOP" }] };
    const mk = () => new Response(`data: ${JSON.stringify(chunk)}\n\n`, { status: 200 });
    const spy = vi.spyOn(globalThis, "fetch").mockImplementation(async () => mk());
    const cfg = { provider: "gemini", model: "gemini-3.5-flash-lite", apiKey: "k", baseUrl: "https://generativelanguage.googleapis.com" } as any;
    const run = async () => { const ev: any[] = []; for await (const e of streamChat(cfg, [{ role: "user", content: "hi" }])) ev.push(e); return ev; };
    const a = (await run()).find((e) => e.type === "tool-call-start");
    const b = (await run()).find((e) => e.type === "tool-call-start");
    expect(a.thoughtSignature).toBe("SIG");
    expect(a.id).not.toBe(b.id);
    spy.mockRestore();
  });
});

describe("Gemini HTTP error formatting (#500)", () => {
  const cfg: ModelConfig = {
    provider: "gemini",
    model: "gemini-2.0-flash",
    apiKey: "AIza-key",
    baseUrl: "https://generativelanguage.googleapis.com",
  };

  async function collectErr(status: number, body: string, headers?: Record<string, string>) {
    const spy = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation(async () => new Response(body, { status, headers }));
    try {
      const events: Array<{ type: string; error?: string }> = [];
      for await (const ev of streamChat(cfg, [{ role: "user", content: "hi" }])) {
        events.push(ev as { type: string; error?: string });
      }
      return events.find((e) => e.type === "error");
    } finally {
      spy.mockRestore();
    }
  }

  it("401 / 403 include status code and upstream JSON message", async () => {
    const err401 = await collectErr(401, '{"error":{"code":401,"message":"API key not valid."}}');
    expect(err401?.error).toBe("Invalid Gemini API key (401): API key not valid.");

    const err403 = await collectErr(403, '{"error":{"code":403,"message":"Generative Language API disabled"}}');
    expect(err403?.error).toBe("Invalid Gemini API key (403): Generative Language API disabled");
  });

  it("429 includes status code and upstream RPM/quota message (supports array-wrapped JSON)", async () => {
    const err = await collectErr(
      429,
      '[{"error":{"code":429,"message":"Quota exceeded for quota metric PerDay"}}]',
    );
    expect(err?.error).toBe("Gemini rate limit exceeded (429): Quota exceeded for quota metric PerDay");
  });

  it("503 HTML error page includes status code and strips HTML tags", async () => {
    const err = await collectErr(
      503,
      "<!DOCTYPE html><html><head><title>503 Unavailable</title></head><body><h1>Backend temporarily down</h1></body></html>",
    );
    expect(err?.error).toBe("Gemini API error (503): Backend temporarily down");
  });
});
