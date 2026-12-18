import { describe, expect, it } from "vitest";
import {
  MAX_ERROR_DETAIL_CHARS,
  extractAnthropicSdkErrorDetail,
  extractUpstreamErrorDetail,
  formatHttpProviderError,
} from "./error-format";

describe("extractUpstreamErrorDetail", () => {
  it("extracts JSON error.message cleanly", () => {
    expect(
      extractUpstreamErrorDetail('{"error":{"type":"invalid_api_key","message":"Incorrect API key provided"}}'),
    ).toBe("Incorrect API key provided");
  });

  it("extracts Gemini array-wrapped error.message", () => {
    expect(
      extractUpstreamErrorDetail('[{"error":{"code":429,"message":"Quota exceeded for quota metric RPM"}}]'),
    ).toBe("Quota exceeded for quota metric RPM");
  });

  it("extracts string error / top-level message / detail fields", () => {
    expect(extractUpstreamErrorDetail('{"error":"upstream overloaded"}')).toBe("upstream overloaded");
    expect(extractUpstreamErrorDetail('{"message":"Too many requests"}')).toBe("Too many requests");
    expect(extractUpstreamErrorDetail('{"detail":"Balance insufficient"}')).toBe("Balance insufficient");
  });

  it("falls back to raw JSON when no message field is present", () => {
    expect(extractUpstreamErrorDetail('{"error":{"type":"auth_error"}}')).toBe(
      '{"error":{"type":"auth_error"}}',
    );
  });

  it("strips HTML error pages (tags, style, script, doctype) instead of dumping raw HTML", () => {
    const html = `<!DOCTYPE html>
      <html>
        <head>
          <title>503 Service Temporarily Unavailable</title>
          <style>body { font-family: sans-serif; color: red; }</style>
          <script>console.log("ignore");</script>
        </head>
        <body>
          <center><h1>503 Service Temporarily Unavailable</h1></center>
          <hr><center>nginx/1.24.0</center>
        </body>
      </html>`;
    const detail = extractUpstreamErrorDetail(html);
    expect(detail).toBe("503 Service Temporarily Unavailable nginx/1.24.0");
    expect(detail).not.toContain("<html");
    expect(detail).not.toContain("<style");
    expect(detail).not.toContain("font-family");
    expect(detail).not.toContain("ignore");
  });

  it("falls back to <title> when HTML has no body text", () => {
    const html = "<html><head><title>502 Bad Gateway &amp; Retry</title></head><body></body></html>";
    expect(extractUpstreamErrorDetail(html)).toBe("502 Bad Gateway & Retry");
  });

  it("truncates long upstream messages to MAX_ERROR_DETAIL_CHARS with ellipsis", () => {
    const longMsg = "x".repeat(500);
    const detail = extractUpstreamErrorDetail(JSON.stringify({ error: { message: longMsg } }));
    expect(detail.length).toBe(MAX_ERROR_DETAIL_CHARS + 1);
    expect(detail.endsWith("…")).toBe(true);
  });

  it("returns empty string for empty/whitespace bodies", () => {
    expect(extractUpstreamErrorDetail("")).toBe("");
    expect(extractUpstreamErrorDetail("   \n\t  ")).toBe("");
    expect(extractUpstreamErrorDetail(null)).toBe("");
  });
});

describe("extractAnthropicSdkErrorDetail", () => {
  it("extracts nested error.message from parsed SDK error object", () => {
    expect(
      extractAnthropicSdkErrorDetail({
        status: 401,
        error: { type: "error", error: { type: "authentication_error", message: "invalid x-api-key" } },
        message: '401 {"type":"error","error":{"message":"invalid x-api-key"}}',
      }),
    ).toBe("invalid x-api-key");
  });

  it("strips leading status code and HTML from SDK message when error object is absent", () => {
    expect(
      extractAnthropicSdkErrorDetail({
        status: 503,
        error: undefined,
        message: "503 <!DOCTYPE html><html><body><h1>503 Service Unavailable</h1></body></html>",
      }),
    ).toBe("503 Service Unavailable");
  });

  it("returns empty string for SDK no-body placeholder", () => {
    expect(
      extractAnthropicSdkErrorDetail({
        status: 503,
        error: undefined,
        message: "503 status code (no body)",
      }),
    ).toBe("");
  });
});

describe("formatHttpProviderError", () => {
  it("formats auth/budget/ratelimit/http categories with status and detail", () => {
    expect(
      formatHttpProviderError({ providerName: "OpenAI", status: 401, detail: "bad key", category: "auth" }),
    ).toBe("Invalid OpenAI API key (401): bad key");
    expect(
      formatHttpProviderError({ providerName: "OpenAI", status: 401, detail: "", category: "auth" }),
    ).toBe("Invalid OpenAI API key (401)");
    expect(
      formatHttpProviderError({
        providerName: "Pie",
        status: 429,
        detail: "Weekly cap reached",
        category: "budget",
      }),
    ).toBe("Pie: quota exhausted — manage your subscription (429): Weekly cap reached");
    expect(
      formatHttpProviderError({
        providerName: "OpenAI",
        status: 429,
        detail: "RPM limit reached",
        retryAfter: "5",
        category: "ratelimit",
      }),
    ).toBe("OpenAI rate limit exceeded (429). Retry after 5s: RPM limit reached");
    expect(
      formatHttpProviderError({
        providerName: "OpenAI",
        status: 503,
        detail: "overloaded",
        category: "http",
      }),
    ).toBe("OpenAI API error (503): overloaded");
  });
});
