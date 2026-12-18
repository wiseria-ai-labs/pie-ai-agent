import { describe, expect, it, vi } from "vitest";
import { streamChatOpenAICompat } from "./openai-compat-core";
import type { ModelConfig } from "@/lib/model-router";

const cfg: ModelConfig = {
  provider: "managed", providerName: "Pie 官方订阅",
  model: "default", apiKey: "sk-virtual", baseUrl: "https://api.pie.chat",
};

function mockResponse(status: number, body: string, headers: Record<string, string> = {}) {
  return {
    ok: false, status,
    text: async () => body,
    clone() { return this; },
    headers: { get: (k: string) => headers[k.toLowerCase()] ?? null },
  } as unknown as Response;
}

// ok:true response whose stream read() throws mid-flight → hits the
// `Stream interrupted` catch in streamChatOpenAICompat.
function mockBrokenStreamResponse() {
  return {
    ok: true, status: 200,
    headers: { get: () => null },
    body: {
      getReader: () => ({
        read: async () => { throw new Error("connection reset"); },
        releaseLock: () => {},
      }),
    },
  } as unknown as Response;
}

// ok:true response that streams the given SSE text once, then closes. Used to
// exercise in-stream error payloads (relay upstream failures) that carry no
// `choices` and would otherwise be dropped as garbage lines.
function mockStreamingResponse(sse: string) {
  const chunk = new TextEncoder().encode(sse);
  let sent = false;
  return {
    ok: true, status: 200,
    headers: { get: () => null },
    body: {
      getReader: () => ({
        read: async () => (sent ? { done: true, value: undefined } : ((sent = true), { done: false, value: chunk })),
        releaseLock: () => {},
      }),
    },
  } as unknown as Response;
}

async function firstEvent(resp: Response) {
  vi.stubGlobal("fetch", vi.fn(async () => resp));
  const gen = streamChatOpenAICompat(cfg, [{ role: "user", content: "hi" }]);
  const { value } = await gen.next();
  vi.unstubAllGlobals();
  return value;
}

describe("openai-compat error.type → kind", () => {
  it("401 → kind:auth with status and upstream message", async () => {
    expect(
      await firstEvent(
        mockResponse(401, '{"error":{"type":"auth_error","message":"Incorrect API key provided"}}'),
      ),
    ).toMatchObject({
      type: "error",
      kind: "auth",
      error: "Invalid Pie 官方订阅 API key (401): Incorrect API key provided",
    });
  });
  it("429 + budget_exceeded → kind:budget with status and upstream message", async () => {
    expect(
      await firstEvent(
        mockResponse(429, '{"error":{"type":"budget_exceeded","message":"Monthly balance exhausted"}}'),
      ),
    ).toMatchObject({
      type: "error",
      kind: "budget",
      error: "Pie 官方订阅: quota exhausted — manage your subscription (429): Monthly balance exhausted",
    });
  });
  it("429 RPM → kind:ratelimit with status, retry-after, and upstream message", async () => {
    expect(
      await firstEvent(
        mockResponse(
          429,
          '{"error":{"type":"rate_limit","message":"Rate limit reached for requests per min (RPM)"}}',
          { "retry-after": "3" },
        ),
      ),
    ).toMatchObject({
      type: "error",
      kind: "ratelimit",
      error: "Pie 官方订阅 rate limit exceeded (429). Retry after 3s: Rate limit reached for requests per min (RPM)",
    });
  });
  it("429 insufficient_quota → kind:ratelimit surfaces quota detail so user distinguishes it from RPM", async () => {
    expect(
      await firstEvent(
        mockResponse(
          429,
          '{"error":{"type":"insufficient_quota","message":"You exceeded your current quota, please check billing."}}',
        ),
      ),
    ).toMatchObject({
      type: "error",
      kind: "ratelimit",
      error: "Pie 官方订阅 rate limit exceeded (429): You exceeded your current quota, please check billing.",
    });
  });
  it("500 → kind:http with status and body", async () => {
    expect(await firstEvent(mockResponse(500, "boom")))
      .toMatchObject({ type: "error", kind: "http", error: "Pie 官方订阅 API error (500): boom" });
  });
  it("503 HTML error page → kind:http with status and stripped text (no raw HTML)", async () => {
    const html =
      "<!DOCTYPE html><html><head><title>503 Down</title><style>body{margin:0}</style></head><body><h1>503 Service Unavailable</h1><p>Try later</p></body></html>";
    const ev = await firstEvent(mockResponse(503, html));
    expect(ev).toMatchObject({ type: "error", kind: "http" });
    expect((ev as { error: string }).error).toContain("(503)");
    expect((ev as { error: string }).error).toContain("503 Service Unavailable");
    expect((ev as { error: string }).error).not.toContain("<html>");
    expect((ev as { error: string }).error).not.toContain("margin:0");
  });
  it("stream interrupted mid-flight → kind:network", async () => {
    expect(await firstEvent(mockBrokenStreamResponse()))
      .toMatchObject({ type: "error", kind: "network" });
  });
  it("in-stream error payload (no choices) → kind:http, not silently dropped", async () => {
    const sse = 'data: {"error":{"message":"upstream timeout"}}\n\ndata: [DONE]\n\n';
    expect(await firstEvent(mockStreamingResponse(sse)))
      .toMatchObject({ type: "error", kind: "http", error: "Pie 官方订阅 API error: upstream timeout" });
  });
  it("in-stream error payload as bare string → kind:http", async () => {
    const sse = 'data: {"error":"gateway exploded"}\n\n';
    expect(await firstEvent(mockStreamingResponse(sse)))
      .toMatchObject({ type: "error", kind: "http", error: "Pie 官方订阅 API error: gateway exploded" });
  });
});
