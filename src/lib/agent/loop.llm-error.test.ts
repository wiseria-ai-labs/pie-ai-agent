/**
 * Issue #500 — LLM stream error path in `runAgentLoop`:
 * - emits `chat-error` with `retryable: true`
 * - preserves per-step snapshot + clears `taskActive: false` (non-image tasks)
 * - keeps task-mode pin (skips `onTaskDone`) so retry stays on the same tab
 * - writes tombstone with `lastTaskSynth` for image tasks (R14)
 * - resuming via `planRetryResumeSeed` continues from the failed step without
 *   re-executing previously completed tools
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import type { AgentEmit } from "./loop";
import { mergeSessionAgentSnapshot } from "./loop";
import { planRetryResumeSeed } from "./abort-resume";
import type { SessionAgentState } from "@/lib/sessions/types";
import type { AgentMessage } from "@/lib/model-router/types";

const chromeMock = {
  tabs: { get: vi.fn().mockResolvedValue({ id: 1, url: "https://example.com", title: "Test" }) },
  scripting: { executeScript: vi.fn().mockResolvedValue([{ result: "<body>hi</body>" }]) },
  storage: { local: { get: vi.fn().mockResolvedValue({}), set: vi.fn() } },
  runtime: { id: "test-ext-id", getURL: vi.fn((p: string) => `chrome-extension://test/${p}`) },
  i18n: { getUILanguage: vi.fn(() => "en") },
};
// @ts-expect-error global chrome stub
globalThis.chrome = chromeMock;

const { storedAgent, toolRunSpy, streamChatImpl } = vi.hoisted(() => ({
  storedAgent: { current: null as SessionAgentState | null },
  toolRunSpy: vi.fn(async () => ({ success: true, observation: "step-1-tool-output" })),
  streamChatImpl: {
    current: async function* () {
      yield { type: "error", error: "Custom API error (503): overloaded", kind: "http" };
    } as (...args: unknown[]) => AsyncGenerator<unknown>,
  },
}));

vi.mock("../../background/image-cache", () => ({
  addImage: vi.fn(),
  evictSession: vi.fn(),
}));
vi.mock("../files/output-store", () => ({ putArtifact: vi.fn() }));
vi.mock("./tools/screenshot", () => ({
  dispatchCaptureVisibleTab: vi.fn(),
  dispatchCaptureFullPageTab: vi.fn(),
}));
vi.mock("./image-hydration", () => ({
  hydrateAttachments: vi.fn((_sid: string, msgs: unknown[]) => ({
    messages: msgs,
    hasImageContent: msgs.some(
      (m) =>
        typeof m === "object" &&
        m !== null &&
        "attachments" in m &&
        Array.isArray((m as { attachments?: unknown[] }).attachments) &&
        (m as { attachments: unknown[] }).attachments.length > 0,
    ),
  })),
}));
vi.mock("./tools", () => ({
  BUILT_IN_TOOLS: [
    {
      name: "web_search",
      description: "search",
      parameters: { type: "object", properties: {} },
      handler: () => toolRunSpy(),
    },
    {
      name: "fail",
      description: "fail",
      parameters: { type: "object", properties: { reason: { type: "string" } } },
      handler: async (args: Record<string, unknown>) => ({
        success: false,
        observation: String(args.reason ?? "failed"),
        terminal: { success: false, summary: String(args.reason ?? "failed") },
      }),
    },
  ],
  getKeyboardTools: vi.fn(() => []),
  getMouseTools: vi.fn(() => []),
  getEditorTools: vi.fn(() => []),
  isKeyboardToolName: vi.fn(() => false),
}));
vi.mock("./tool-names", () => ({
  getToolClass: vi.fn(() => "read"),
  getToolSurface: vi.fn(() => "none"),
  SCREENSHOT_TOOL_NAMES: [],
  SCREENSHOT_TOOL_NAME_SET: new Set<string>(),
  getToolGroup: vi.fn(() => "core"),
  TOOL_GROUPS: {},
}));
vi.mock("./untrusted-wrappers", () => ({
  escapeUntrustedWrappers: vi.fn((s: string) => s),
  escapeTrustedWrappers: vi.fn((s: string) => s),
}));
vi.mock("./prompt", () => ({
  buildAgentSystemPrompt: vi.fn(() => "sys"),
  buildObservationMessage: vi.fn((obs: string) => ({ role: "user", content: obs })),
  buildCurrentTimeBlock: vi.fn((now: number) => `<current_time>epochMs=${now}</current_time>`),
}));
vi.mock("./window", () => ({ applySlidingWindow: vi.fn((hist: unknown) => hist) }));
vi.mock("./elide-stale-observations", () => ({ elideStaleObservations: vi.fn((hist: unknown) => hist) }));
vi.mock("./window-token-budget", () => ({
  applyTokenBudget: vi.fn(async (hist: unknown) => hist),
  estimateTokens: vi.fn(() => 0),
}));
vi.mock("./compact-react-window", () => ({
  compactReactWindow: vi.fn(async (hist: unknown) => hist),
  createDefaultSummarizer: vi.fn(),
}));
vi.mock("../model-router/providers/registry", () => ({
  resolveModelMeta: vi.fn(() => ({
    provider: "openai",
    model: "gpt-4",
    vision: true,
    tools: true,
    maxContextTokens: 128000,
    maxOutputTokens: 4096,
  })),
}));
vi.mock("./history-validation", () => ({
  validateAndRepairAdjacentRoles: vi.fn((hist: unknown) => ({ repaired: hist, violations: [] })),
  dropEmptyMessages: vi.fn((hist: unknown) => hist),
}));
vi.mock("../cdp-input-enabled", () => ({ isCdpInputEnabled: vi.fn(async () => false) }));
vi.mock("../cdp-input-onboarding", () => ({ requestCdpInputConsent: vi.fn() }));
vi.mock("../local-file-request", () => ({ requestLocalFileFromPanel: vi.fn() }));
vi.mock("./tools/files", () => ({
  buildReadLocalFileTool: vi.fn(() => ({ name: "read_local_file", description: "", parameters: {}, execute: vi.fn() })),
  buildRequestLocalFileTool: vi.fn(() => ({ name: "request_local_file", description: "", parameters: {}, execute: vi.fn() })),
  buildOutputFileTool: vi.fn(() => ({ name: "output_file", description: "", parameters: {}, execute: vi.fn() })),
}));
vi.mock("./tools/scratchpad", () => ({ buildScratchpadTools: vi.fn(() => []) }));
vi.mock("../scratchpad/service", () => ({
  saveRecords: vi.fn(),
  updateNotes: vi.fn(),
  readScratchpadRecords: vi.fn(),
  clearScratchpadCollections: vi.fn(),
  getOverview: vi.fn(async () => ""),
}));
vi.mock("../scratchpad/sql-bridge", () => ({ queryScratchpad: vi.fn() }));
vi.mock("@/background/skill-source", () => ({
  getEnabledSkillEntries: vi.fn(async () => []),
  getActiveSkillSource: vi.fn(() => ({
    mode: "idb",
    list: vi.fn(async () => []),
    readFile: vi.fn(async () => null),
    write: vi.fn(async () => {}),
    delete: vi.fn(async () => false),
  })),
}));
vi.mock("../pdf/detect", () => ({
  isFilePdfUrl: vi.fn(() => false),
  isPdfTab: vi.fn(() => false),
  isPdfTabAsync: vi.fn(async () => false),
}));
vi.mock("../../background/cdp-session", () => ({ acquireCdpSession: vi.fn(async () => null) }));
vi.mock("../sessions/storage", () => ({
  getSessionMeta: vi.fn(async () => null),
  setSessionMeta: vi.fn(async () => {}),
  getSessionAgent: vi.fn(async () => storedAgent.current),
  setSessionAgent: vi.fn(async (_sid: string, state: SessionAgentState) => {
    storedAgent.current = state;
  }),
  updateSessionAgent: vi.fn(
    async (_sid: string, fn: (cur: SessionAgentState | null) => SessionAgentState | null) => {
      const next = fn(storedAgent.current);
      if (next) storedAgent.current = next;
      return true;
    },
  ),
}));
vi.mock("../sessions/pin-state", () => ({
  addPinToMeta: vi.fn(async () => {}),
  removePinFromMeta: vi.fn(async () => {}),
}));
vi.mock("../sessions/pending-instructions", () => ({
  drainPending: vi.fn(async () => []),
  hasPending: vi.fn(async () => false),
}));
vi.mock("./loop-drain", () => ({ buildMidTaskUserMessage: vi.fn(() => null) }));
vi.mock("@/background/instruction-broadcast", () => ({ broadcastInstructionState: vi.fn() }));
vi.mock("./wait-for-url-settle", () => ({
  waitForUrlSettle: vi.fn(async () => ({ url: "https://example.com", settled: true })),
}));
vi.mock("./text-tool-invocation", () => ({ parseTextToolInvocations: vi.fn(() => []) }));
vi.mock("../model-router", () => ({
  streamChat: (...args: unknown[]) => streamChatImpl.current(...args),
}));

async function runLoop(opts: {
  messages?: Array<{ role: "user" | "assistant"; content: string; attachments?: unknown[] }>;
  resumedAgentMessages?: AgentMessage[];
  resumedFromStep?: number;
  resumedHasImageContent?: boolean;
  resumedActiveToolGroups?: string[];
  onTaskDone?: () => Promise<void>;
} = {}) {
  const { runAgentLoop } = await import("./loop");
  const emitted: Array<{ type: string; [k: string]: unknown }> = [];
  const emit: AgentEmit = (msg) => {
    emitted.push(msg as { type: string });
  };
  await runAgentLoop({
    emit,
    task: "do multi-step work",
    modelConfig: { provider: "openai", model: "gpt-4o", apiKey: "sk-test", vision: true },
    signal: new AbortController().signal,
    sessionId: "sess-llm-err",
    pinnedTabs: [{ tabId: 1, origin: "https://example.com" }],
    initialFocusTabId: 1,
    onStepSnapshot: async (snapshot) => {
      storedAgent.current = mergeSessionAgentSnapshot(storedAgent.current, snapshot);
    },
    onTaskDone: opts.onTaskDone,
    ...(opts.messages ? { messages: opts.messages as never } : {}),
    ...(opts.resumedAgentMessages
      ? {
          resumedAgentMessages: opts.resumedAgentMessages,
          resumedFromStep: opts.resumedFromStep,
          resumedHasImageContent: opts.resumedHasImageContent,
          resumedActiveToolGroups: opts.resumedActiveToolGroups,
        }
      : {}),
  });
  return { emitted };
}

describe("runAgentLoop — LLM stream error retryable & checkpoint preservation (#500)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    storedAgent.current = null;
  });

  it("step-1 LLM error emits retryable chat-error, clears taskActive, and preserves task pin", async () => {
    const onTaskDone = vi.fn(async () => {});
    streamChatImpl.current = async function* () {
      yield { type: "error", error: "Custom API error (503): service unavailable", kind: "http" };
    };

    const { emitted } = await runLoop({ onTaskDone });
    const err = emitted.find((m) => m.type === "chat-error");
    expect(err).toMatchObject({
      type: "chat-error",
      error: "Custom API error (503): service unavailable",
      kind: "http",
      retryable: true,
    });
    expect(onTaskDone).not.toHaveBeenCalled();
    expect(storedAgent.current?.taskActive).toBe(false);
    expect(storedAgent.current?.stepIndex).toBe(0);
    expect(planRetryResumeSeed(storedAgent.current)).toBeNull();
  });

  it("mid-task step-2 LLM error preserves step-1 snapshot, and retry resumes without re-running step-1 tool", async () => {
    const onTaskDone = vi.fn(async () => {});
    let callCount = 0;
    const seenHistories: AgentMessage[][] = [];

    streamChatImpl.current = async function* (_cfg: unknown, hist: unknown) {
      callCount += 1;
      seenHistories.push(structuredClone(hist as AgentMessage[]));
      if (callCount === 1) {
        yield { type: "tool-call-start", id: "call_1", index: 0, name: "web_search" };
        yield { type: "tool-call-end", index: 0 };
        yield { type: "done", stopReason: "tool_calls", usage: { inputTokens: 10, outputTokens: 5 } };
        return;
      }
      if (callCount === 2) {
        yield { type: "error", error: "Custom API error (503): temporarily down", kind: "http" };
        return;
      }
      yield { type: "text-delta", text: "Resumed and finished!" };
      yield { type: "done", stopReason: "end", usage: { inputTokens: 20, outputTokens: 5 } };
    };

    // First run: step 1 succeeds (runs web_search), step 2 fails with 503.
    const first = await runLoop({ onTaskDone });
    expect(toolRunSpy).toHaveBeenCalledTimes(1);
    expect(first.emitted.find((m) => m.type === "chat-error")).toMatchObject({
      retryable: true,
      kind: "http",
    });
    expect(onTaskDone).not.toHaveBeenCalled();
    expect(storedAgent.current?.stepIndex).toBe(1);
    expect(storedAgent.current?.taskActive).toBe(false);
    expect(storedAgent.current?.lastTaskSynth).toBeUndefined();

    // Build retry seed from persisted snapshot and run loop again.
    const seed = planRetryResumeSeed(storedAgent.current);
    expect(seed).not.toBeNull();
    expect(seed!.resumedFromStep).toBe(1);

    const second = await runLoop({
      onTaskDone,
      resumedAgentMessages: seed!.resumedAgentMessages,
      resumedFromStep: seed!.resumedFromStep,
      resumedHasImageContent: seed!.resumedHasImageContent,
      resumedActiveToolGroups: seed!.resumedActiveToolGroups,
    });

    // Step-1 tool was NOT re-executed on retry; LLM received the preserved tool_result history.
    expect(toolRunSpy).toHaveBeenCalledTimes(1);
    expect(callCount).toBe(3);
    expect(JSON.stringify(seenHistories[2])).toContain("step-1-tool-output");
    expect(second.emitted.find((m) => m.type === "chat-chunk")).toMatchObject({
      text: "Resumed and finished!",
    });
    expect(second.emitted.some((m) => m.type === "chat-done")).toBe(true);
    expect(onTaskDone).toHaveBeenCalledTimes(1);
  });

  it("image-bearing task LLM error writes tombstone with lastTaskSynth (R14) while still marking error retryable", async () => {
    streamChatImpl.current = async function* () {
      yield { type: "error", error: "OpenAI API error (503): overloaded", kind: "http" };
    };

    const { emitted } = await runLoop({
      messages: [
        {
          role: "user",
          content: "describe this",
          attachments: [
            { kind: "image", id: "img-1", mediaType: "image/jpeg", data: "AAAA", width: 10, height: 10, byteLength: 3 },
          ],
        },
      ],
    });

    expect(emitted.find((m) => m.type === "chat-error")).toMatchObject({ retryable: true });
    expect(storedAgent.current?.stepIndex).toBe(0);
    expect(storedAgent.current?.agentMessages).toEqual([]);
    expect(storedAgent.current?.taskActive).toBe(false);
    expect(storedAgent.current?.lastTaskSynth).toContain("[任务失败]");
    expect(planRetryResumeSeed(storedAgent.current)).toBeNull();
  });

  it("LLM fail-tool termination does NOT emit retryable chat-error and still writes tombstone", async () => {
    const onTaskDone = vi.fn(async () => {});
    streamChatImpl.current = async function* () {
      yield { type: "tool-call-start", id: "call_f", index: 0, name: "fail" };
      yield { type: "tool-call-delta", index: 0, argsDelta: '{"reason":"page blocked"}' };
      yield { type: "tool-call-end", index: 0 };
      yield { type: "done", stopReason: "tool_calls", usage: { inputTokens: 10, outputTokens: 5 } };
    };

    const { emitted } = await runLoop({ onTaskDone });
    expect(emitted.some((m) => m.type === "chat-error")).toBe(false);
    expect(onTaskDone).toHaveBeenCalledTimes(1);
    expect(storedAgent.current?.stepIndex).toBe(0);
    expect(storedAgent.current?.agentMessages).toEqual([]);
    expect(storedAgent.current?.lastTaskSynth).toContain("[任务失败]");
  });

  it("background SW local chat-error emitters never set retryable: true", async () => {
    const { readFileSync } = await import("node:fs");
    const { resolve } = await import("node:path");
    const bgSrc = readFileSync(resolve(process.cwd(), "src/background/index.ts"), "utf8");
    expect(bgSrc).not.toMatch(/type:\s*"chat-error"[\s\S]{0,200}retryable/);
  });
});
