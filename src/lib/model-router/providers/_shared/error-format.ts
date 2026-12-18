/**
 * Issue #500 — Shared HTTP error-body extraction & formatting for all four
 * model-router transports (`openai-compat-core`, `openai`, `gemini`,
 * `anthropic-sdk-core`).
 *
 * Goals:
 * - Always surface the HTTP status code and the upstream provider's error
 *   message (even on 401/403/429 so users can tell RPM throttling apart from
 *   daily quota exhaustion, insufficient balance, or key-permission errors).
 * - Prefer JSON `error.message` (or common relay equivalents) over raw JSON.
 * - Strip HTML error pages (Cloudflare / Nginx / ALB 502/503) instead of
 *   dumping raw tags/CSS into the chat error banner.
 * - Truncate extracted text to a bounded length (`MAX_ERROR_DETAIL_CHARS`).
 */

export const MAX_ERROR_DETAIL_CHARS = 300;

const HTML_START_RE =
  /^(?:<!doctype\s+html\b|<html\b|<head\b|<body\b|<title\b|<h[1-6]\b|<div\b|<p\b|<center\b)/i;
const HTML_MARKER_RE = /<!doctype\s+html\b|<html[\s>]|<body[\s>]/i;

function decodeBasicHtmlEntities(text: string): string {
  return text
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'");
}

function looksLikeHtml(text: string): boolean {
  return HTML_START_RE.test(text) || HTML_MARKER_RE.test(text.slice(0, 512));
}

function stripHtmlErrorPage(html: string): string {
  const withoutScripts = html
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, " ")
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, " ");

  const extractPlain = (fragment: string): string =>
    decodeBasicHtmlEntities(fragment.replace(/<[^>]+>/g, " "))
      .replace(/\s+/g, " ")
      .trim();

  const bodyMatch = withoutScripts.match(/<body\b[^>]*>([\s\S]*?)<\/body>/i);
  if (bodyMatch) {
    const bodyText = extractPlain(bodyMatch[1]!);
    if (bodyText) return bodyText;
  }

  const titleMatch = withoutScripts.match(/<title\b[^>]*>([\s\S]*?)<\/title>/i);
  if (titleMatch) {
    const titleText = extractPlain(titleMatch[1]!);
    if (titleText) return titleText;
  }

  return extractPlain(withoutScripts);
}

function extractMessageFromParsedJson(value: unknown): string | null {
  if (Array.isArray(value)) {
    return value.length > 0 ? extractMessageFromParsedJson(value[0]) : null;
  }
  if (!value || typeof value !== "object") return null;
  const obj = value as Record<string, unknown>;

  if (typeof obj.error === "string" && obj.error.trim()) {
    return obj.error;
  }
  if (obj.error && typeof obj.error === "object") {
    const inner = obj.error as Record<string, unknown>;
    if (typeof inner.message === "string" && inner.message.trim()) {
      return inner.message;
    }
    if (
      inner.error &&
      typeof inner.error === "object" &&
      typeof (inner.error as Record<string, unknown>).message === "string" &&
      ((inner.error as Record<string, unknown>).message as string).trim()
    ) {
      return (inner.error as Record<string, unknown>).message as string;
    }
  }
  if (typeof obj.message === "string" && obj.message.trim()) {
    return obj.message;
  }
  if (typeof obj.detail === "string" && obj.detail.trim()) {
    return obj.detail;
  }
  return null;
}

function normalizeAndTruncate(text: string, maxChars: number): string {
  const cleaned = looksLikeHtml(text)
    ? stripHtmlErrorPage(text)
    : text.replace(/\s+/g, " ").trim();
  if (!cleaned) return "";
  if (cleaned.length <= maxChars) return cleaned;
  return `${cleaned.slice(0, maxChars).trimEnd()}…`;
}

/**
 * Extract a concise, human-readable detail string from an upstream error
 * response body (raw text or already-parsed JSON object).
 *
 * Returns `""` when the body is empty or contains no readable text.
 */
export function extractUpstreamErrorDetail(
  raw: unknown,
  maxChars: number = MAX_ERROR_DETAIL_CHARS,
): string {
  if (raw == null) return "";

  if (typeof raw === "object") {
    const extracted = extractMessageFromParsedJson(raw);
    if (extracted) return normalizeAndTruncate(extracted, maxChars);
    try {
      return normalizeAndTruncate(JSON.stringify(raw), maxChars);
    } catch {
      return "";
    }
  }

  if (typeof raw !== "string") return "";
  const trimmed = raw.trim();
  if (!trimmed) return "";

  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      const extracted = extractMessageFromParsedJson(parsed);
      if (extracted) return normalizeAndTruncate(extracted, maxChars);
    } catch {
      // Not valid JSON — fall through to HTML / plain-text handling.
    }
  }

  return normalizeAndTruncate(trimmed, maxChars);
}

/**
 * Extract detail from an `@anthropic-ai/sdk` `APIError`, whose `.error` holds
 * the parsed JSON body when JSON, and whose `.message` otherwise carries
 * `"<status> <raw body>"` or `"<status> status code (no body)"`.
 */
export function extractAnthropicSdkErrorDetail(
  err: { status?: number; error?: unknown; message?: string },
  maxChars: number = MAX_ERROR_DETAIL_CHARS,
): string {
  if (err.error != null) {
    return extractUpstreamErrorDetail(err.error, maxChars);
  }
  const msg = typeof err.message === "string" ? err.message.trim() : "";
  if (!msg) return "";
  const stripped =
    err.status != null && msg.startsWith(`${err.status} `)
      ? msg.slice(`${err.status} `.length).trim()
      : msg;
  if (
    !stripped ||
    stripped === "status code (no body)" ||
    stripped === "(no status code or body)"
  ) {
    return "";
  }
  return extractUpstreamErrorDetail(stripped, maxChars);
}

export interface FormatHttpProviderErrorInput {
  providerName: string;
  status?: number;
  detail: string;
  retryAfter?: string | null;
  category: "auth" | "budget" | "ratelimit" | "http";
}

/**
 * Format a provider HTTP error string that preserves the friendly summary
 * prefix while always carrying `(status)` and the extracted upstream detail.
 */
export function formatHttpProviderError(input: FormatHttpProviderErrorInput): string {
  const { providerName, status, detail, retryAfter, category } = input;
  const statusTag = status != null ? ` (${status})` : "";
  const suffix = detail ? `: ${detail}` : "";

  switch (category) {
    case "auth":
      return `Invalid ${providerName} API key${statusTag}${suffix}`;
    case "budget":
      return `${providerName}: quota exhausted — manage your subscription${statusTag}${suffix}`;
    case "ratelimit":
      return `${providerName} rate limit exceeded${statusTag}${retryAfter ? `. Retry after ${retryAfter}s` : ""}${suffix}`;
    case "http":
      return `${providerName} API error${statusTag}${suffix}`;
  }
}
