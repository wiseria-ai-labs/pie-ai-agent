import { beforeEach, describe, expect, it, vi } from "vitest";
import { createPortHandlers } from "./port-handlers";
import { EMPTY_SLOT, type SessionRuntimeSlot } from "./runtime-map";
import type { PortMessageToPanel } from "@/types";
import { _clearPendingForTests, registerDownload } from "./download-pending";

function makeDeps() {
  const slotsRef = { current: new Map<string, SessionRuntimeSlot>() };
  const setSlots = vi.fn((updater: any) => {
    slotsRef.current =
      typeof updater === "function" ? updater(slotsRef.current) : updater;
  });
  const persistMessages = vi.fn(async () => {});
  return { slotsRef, setSlots, persistMessages };
}

describe("port-handlers — handleMessage routing", () => {
  describe("chat-chunk", () => {
    it("appends text to the slot identified by message.sessionId", () => {
      const deps = makeDeps();
      const { handleMessage } = createPortHandlers(deps);
      handleMessage({ type: "chat-chunk", text: "hi", sessionId: "s1" } as PortMessageToPanel);
      expect(deps.slotsRef.current.get("s1")?.accumulated).toBe("hi");
      expect(deps.slotsRef.current.get("s1")?.streamingText).toBe("hi");
    });

    it("does not touch other sessions' slots", () => {
      const deps = makeDeps();
      deps.slotsRef.current.set("s2", { ...EMPTY_SLOT, accumulated: "existing" });
      const { handleMessage } = createPortHandlers(deps);
      handleMessage({ type: "chat-chunk", text: "x", sessionId: "s1" } as PortMessageToPanel);
      expect(deps.slotsRef.current.get("s2")?.accumulated).toBe("existing");
    });
  });

  describe("chat-error", () => {
    it("flushes partial text and stores the error string", async () => {
      const deps = makeDeps();
      deps.slotsRef.current.set("s1", {
        ...EMPTY_SLOT,
        accumulated: "partial",
        streaming: true,
        streamFinished: false,
      });
      const { handleMessage } = createPortHandlers(deps);
      handleMessage({ type: "chat-error", error: "boom", sessionId: "s1" } as PortMessageToPanel);
      const slot = deps.slotsRef.current.get("s1")!;
      expect(slot.error).toBe("boom");
      expect(slot.streaming).toBe(false);
      expect(slot.streamFinished).toBe(true);
      expect(slot.messages).toEqual([{ role: "assistant", content: "partial" }]);
      expect(deps.persistMessages).toHaveBeenCalledWith(
        "s1",
        [{ role: "assistant", content: "partial" }],
      );
      expect(slot.errorRetryable).toBe(false);
    });

    it("sets errorRetryable=true only when chat-error carries retryable: true, and agent-done-task preserves it (#500)", () => {
      const deps = makeDeps();
      deps.slotsRef.current.set("s1", {
        ...EMPTY_SLOT,
        streaming: true,
        streamFinished: false,
      });
      const { handleMessage } = createPortHandlers(deps);
      handleMessage({
        type: "chat-error",
        error: "Custom API error (503): overloaded",
        kind: "http",
        retryable: true,
        sessionId: "s1",
      });
      expect(deps.slotsRef.current.get("s1")).toMatchObject({
        error: "Custom API error (503): overloaded",
        errorKind: "http",
        errorRetryable: true,
        streaming: false,
      });

      // emitDone immediately follows chat-error with agent-done-task — must NOT clear error/errorRetryable.
      handleMessage({
        type: "agent-done-task",
        success: false,
        summary: "LLM stream error: Custom API error (503): overloaded",
        stepCount: 2,
        sessionId: "s1",
      });
      expect(deps.slotsRef.current.get("s1")).toMatchObject({
        error: "Custom API error (503): overloaded",
        errorRetryable: true,
        streaming: false,
      });

      // Subsequent non-retryable local SW error flips errorRetryable back to false.
      handleMessage({
        type: "chat-error",
        error: "No config selected. Open Settings to create one.",
        sessionId: "s1",
      });
      expect(deps.slotsRef.current.get("s1")).toMatchObject({
        error: "No config selected. Open Settings to create one.",
        errorRetryable: false,
      });
    });
  });
});

describe("chat-done", () => {
  it("flushes accumulated text into messages and resets streaming", async () => {
    const deps = makeDeps();
    deps.slotsRef.current.set("s1", {
      ...EMPTY_SLOT,
      accumulated: "hello world",
      streamingText: "hello world",
      streaming: true,
      streamFinished: false,
    });
    const { handleMessage } = createPortHandlers(deps);
    handleMessage({ type: "chat-done", sessionId: "s1" } as PortMessageToPanel);
    const slot = deps.slotsRef.current.get("s1")!;
    expect(slot.messages).toEqual([{ role: "assistant", content: "hello world" }]);
    expect(slot.accumulated).toBe("");
    expect(slot.streamingText).toBe("");
    expect(slot.streaming).toBe(false);
    expect(slot.streamFinished).toBe(true);
    // persistMessages called with the new messages array
    expect(deps.persistMessages).toHaveBeenCalledWith(
      "s1",
      [{ role: "assistant", content: "hello world" }],
    );
  });

  it("does not append an empty assistant message when accumulated is whitespace", () => {
    const deps = makeDeps();
    deps.slotsRef.current.set("s1", {
      ...EMPTY_SLOT,
      accumulated: "   ",
      streaming: true,
      streamFinished: false,
    });
    const { handleMessage } = createPortHandlers(deps);
    handleMessage({ type: "chat-done", sessionId: "s1" } as PortMessageToPanel);
    const slot = deps.slotsRef.current.get("s1")!;
    expect(slot.messages).toEqual([]);
    expect(slot.streaming).toBe(false);
  });
});

describe("queued instruction boundaries", () => {
  it.each(["chat-done", "chat-error", "agent-done-task", "disconnect"] as const)(
    "flushes partial output before an unacknowledged instruction on %s",
    (terminal) => {
      const deps = makeDeps();
      const instruction = { role: "user" as const, content: "later", id: "queued" };
      deps.slotsRef.current.set("s1", {
        ...EMPTY_SLOT,
        messages: [{ role: "user", content: "original" }, instruction],
        accumulated: "partial",
        streamingThinking: "thought",
        streaming: true,
        streamFinished: false,
        unconsumedInstructionIds: new Set(["queued"]),
      });
      const handlers = createPortHandlers(deps);
      if (terminal === "disconnect") {
        handlers.makeDisconnectHandler("s1")();
      } else if (terminal === "agent-done-task") {
        handlers.handleMessage({
          type: terminal, sessionId: "s1", success: false, summary: "stopped", stepCount: 1,
        });
      } else if (terminal === "chat-error") {
        handlers.handleMessage({ type: terminal, sessionId: "s1", error: "failed" });
      } else {
        handlers.handleMessage({ type: terminal, sessionId: "s1" });
      }
      const expected = [
        { role: "user", content: "original" },
        { role: "assistant", content: "partial", thinking: "thought" },
        ...(terminal === "agent-done-task"
          ? [{ role: "agent-summary", success: false, summary: "stopped", stepCount: 1 }]
          : []),
        instruction,
      ];
      expect(deps.slotsRef.current.get("s1")!.messages).toEqual(expected);
      expect(deps.persistMessages).toHaveBeenCalledWith("s1", expected);
    },
  );

  it("updates a step before the user message queued between its events", () => {
    const deps = makeDeps();
    deps.slotsRef.current.set("s1", {
      ...EMPTY_SLOT,
      messages: [
        { role: "user", content: "original" },
        { role: "agent-step", stepIndex: 0, tool: "click", args: {}, status: "pending" },
        { role: "user", content: "later", id: "queued" },
      ],
      unconsumedInstructionIds: new Set(["queued"]),
    });
    const { handleMessage } = createPortHandlers(deps);
    handleMessage({
      type: "agent-step", sessionId: "s1", stepIndex: 0, tool: "click",
      args: {}, status: "ok", observation: "clicked",
    });
    expect(deps.slotsRef.current.get("s1")!.messages).toEqual([
      { role: "user", content: "original" },
      { role: "agent-step", stepIndex: 0, tool: "click", args: {}, status: "ok", resolvedElement: undefined, observation: "clicked" },
      { role: "user", content: "later", id: "queued" },
    ]);
  });

  it("restores multiple late cancellations in queue order and keeps the remaining instruction pending", () => {
    const deps = makeDeps();
    const first = { role: "user" as const, content: "first", id: "a" };
    const second = { role: "user" as const, content: "second", id: "b" };
    const third = { role: "user" as const, content: "third", id: "c" };
    deps.slotsRef.current.set("s1", {
      ...EMPTY_SLOT,
      messages: [{ role: "user", content: "original" }, third],
      accumulated: "answer 1",
      unconsumedInstructionIds: new Set(["a", "b", "c"]),
      cancelledInstructionMessages: new Map([["b", second], ["a", first]]),
      settledInstructionIds: new Set(["a", "b"]),
    });
    const { handleMessage } = createPortHandlers(deps);
    handleMessage({ type: "chat-instructions-consumed", sessionId: "s1", chatMessageIds: ["a", "b"] });
    expect(deps.slotsRef.current.get("s1")!.messages).toEqual([
      { role: "user", content: "original" },
      { role: "assistant", content: "answer 1" }, first, second, third,
    ]);
    expect(deps.slotsRef.current.get("s1")!.unconsumedInstructionIds).toEqual(new Set(["c"]));
    handleMessage({ type: "chat-chunk", sessionId: "s1", text: "answer 2" });
    handleMessage({ type: "chat-done", sessionId: "s1" });
    expect(deps.slotsRef.current.get("s1")!.messages).toEqual([
      { role: "user", content: "original" },
      { role: "assistant", content: "answer 1" }, first, second,
      { role: "assistant", content: "answer 2" }, third,
    ]);
  });

  it("does not restart a task when the only rejected instruction was cancelled", () => {
    const deps = makeDeps();
    const post = vi.fn(() => true);
    deps.slotsRef.current.set("s1", {
      ...EMPTY_SLOT,
      messages: [{ role: "user", content: "original" }],
      accumulated: "answer",
      streaming: true,
      streamFinished: false,
      unconsumedInstructionIds: new Set(["cancelled"]),
    });
    const { handleMessage } = createPortHandlers({ ...deps, postMessageRef: { current: post } });
    handleMessage({
      type: "chat-instruction-rejected", sessionId: "s1", chatMessageId: "cancelled", reason: "not-streaming",
    });
    expect(post).not.toHaveBeenCalled();
    expect(deps.slotsRef.current.get("s1")).toMatchObject({
      messages: [{ role: "user", content: "original" }, { role: "assistant", content: "answer" }],
      streaming: false,
      streamFinished: true,
    });
  });
});

describe("agent-step", () => {
  it("flushes pending accumulated text before appending the step", () => {
    const deps = makeDeps();
    deps.slotsRef.current.set("s1", {
      ...EMPTY_SLOT,
      accumulated: "thinking…",
      streamingText: "thinking…",
      streaming: true,
      streamFinished: false,
    });
    const { handleMessage } = createPortHandlers(deps);
    handleMessage({
      type: "agent-step",
      sessionId: "s1",
      stepIndex: 0,
      tool: "click",
      args: { selector: "#x" },
      status: "pending",
    } as PortMessageToPanel);
    const slot = deps.slotsRef.current.get("s1")!;
    expect(slot.messages).toEqual([
      { role: "assistant", content: "thinking…" },
      {
        role: "agent-step",
        stepIndex: 0,
        tool: "click",
        args: { selector: "#x" },
        resolvedElement: undefined,
        status: "pending",
        observation: undefined,
      },
    ]);
    expect(slot.accumulated).toBe("");
    expect(slot.streamingText).toBe("");
  });

  it("updates the existing trailing step bubble when stepIndex+tool match", () => {
    const deps = makeDeps();
    deps.slotsRef.current.set("s1", {
      ...EMPTY_SLOT,
      messages: [
        {
          role: "agent-step",
          stepIndex: 0,
          tool: "click",
          args: { selector: "#x" },
          resolvedElement: undefined,
          status: "pending",
          observation: undefined,
        },
      ],
    });
    const { handleMessage } = createPortHandlers(deps);
    handleMessage({
      type: "agent-step",
      sessionId: "s1",
      stepIndex: 0,
      tool: "click",
      args: { selector: "#x" },
      status: "ok",
      observation: "clicked",
    } as PortMessageToPanel);
    const slot = deps.slotsRef.current.get("s1")!;
    expect(slot.messages).toHaveLength(1);
    expect(slot.messages[0]).toMatchObject({ status: "ok", observation: "clicked" });
  });

  it("appends a second same-name remote step at the same stepIndex (does not collapse)", () => {
    const deps = makeDeps();
    const { handleMessage } = createPortHandlers(deps);
    const remoteStep = (observation: string): PortMessageToPanel =>
      ({
        type: "agent-step",
        sessionId: "s1",
        stepIndex: 1,
        tool: "web_search",
        args: { q: observation },
        status: "ok",
        remote: true,
        observation,
      }) as PortMessageToPanel;
    handleMessage(remoteStep("first"));
    handleMessage(remoteStep("second"));
    const messages = deps.slotsRef.current.get("s1")!.messages;
    expect(messages).toHaveLength(2);
    expect(messages[0]).toMatchObject({
      role: "agent-step",
      stepIndex: 1,
      tool: "web_search",
      remote: true,
      observation: "first",
    });
    expect(messages[1]).toMatchObject({
      role: "agent-step",
      stepIndex: 1,
      tool: "web_search",
      remote: true,
      observation: "second",
    });
  });

  it("appends a new step when stepIndex differs", () => {
    const deps = makeDeps();
    deps.slotsRef.current.set("s1", {
      ...EMPTY_SLOT,
      messages: [
        {
          role: "agent-step",
          stepIndex: 0,
          tool: "click",
          args: { selector: "#a" },
          resolvedElement: undefined,
          status: "ok",
          observation: "clicked",
        },
      ],
    });
    const { handleMessage } = createPortHandlers(deps);
    handleMessage({
      type: "agent-step",
      sessionId: "s1",
      stepIndex: 1,
      tool: "type",
      args: { text: "hi" },
      status: "pending",
    } as PortMessageToPanel);
    expect(deps.slotsRef.current.get("s1")!.messages).toHaveLength(2);
  });
});

describe("agent-done-task", () => {
  it("appends agent-summary, resets streaming, persists", () => {
    const deps = makeDeps();
    deps.slotsRef.current.set("s1", { ...EMPTY_SLOT, streaming: true, streamFinished: false });
    const { handleMessage } = createPortHandlers(deps);
    handleMessage({
      type: "agent-done-task",
      sessionId: "s1",
      success: true,
      summary: "ok",
      stepCount: 3,
    } as PortMessageToPanel);
    const slot = deps.slotsRef.current.get("s1")!;
    expect(slot.messages).toEqual([
      { role: "agent-summary", success: true, summary: "ok", stepCount: 3 },
    ]);
    expect(slot.streaming).toBe(false);
    expect(slot.streamFinished).toBe(true);
    expect(deps.persistMessages).toHaveBeenCalledWith(
      "s1",
      [{ role: "agent-summary", success: true, summary: "ok", stepCount: 3 }],
    );
  });

  it("flushes in-flight streamed text/thinking before the summary on mid-stream abort", () => {
    const deps = makeDeps();
    deps.slotsRef.current.set("s1", {
      ...EMPTY_SLOT,
      accumulated: "partial answer",
      streamingText: "partial answer",
      streamingThinking: "was thinking",
      streaming: true,
      streamFinished: false,
    });
    const { handleMessage } = createPortHandlers(deps);
    handleMessage({
      type: "agent-done-task",
      sessionId: "s1",
      success: false,
      summary: "任务已取消",
      stepCount: 2,
    } as PortMessageToPanel);
    const slot = deps.slotsRef.current.get("s1")!;
    // The streamed assistant turn must survive — not be discarded by the reset.
    expect(slot.messages).toEqual([
      { role: "assistant", content: "partial answer", thinking: "was thinking" },
      { role: "agent-summary", success: false, summary: "任务已取消", stepCount: 2 },
    ]);
    expect(slot.accumulated).toBe("");
    expect(slot.streamingText).toBe("");
    expect(slot.streamingThinking).toBe("");
    expect(deps.persistMessages).toHaveBeenCalledWith("s1", [
      { role: "assistant", content: "partial answer", thinking: "was thinking" },
      { role: "agent-summary", success: false, summary: "任务已取消", stepCount: 2 },
    ]);
  });

  it("forwards summaryKey (#354) onto the agent-summary row when present", () => {
    const deps = makeDeps();
    deps.slotsRef.current.set("s1", { ...EMPTY_SLOT, streaming: true, streamFinished: false });
    const { handleMessage } = createPortHandlers(deps);
    handleMessage({
      type: "agent-done-task",
      sessionId: "s1",
      success: false,
      summary: "Task stopped.",
      summaryKey: "agentSummary.abort.stopped",
      stepCount: 2,
    } as PortMessageToPanel);
    const slot = deps.slotsRef.current.get("s1")!;
    expect(slot.messages).toEqual([
      {
        role: "agent-summary",
        success: false,
        summary: "Task stopped.",
        summaryKey: "agentSummary.abort.stopped",
        stepCount: 2,
      },
    ]);
    expect(deps.persistMessages).toHaveBeenCalledWith("s1", [
      {
        role: "agent-summary",
        success: false,
        summary: "Task stopped.",
        summaryKey: "agentSummary.abort.stopped",
        stepCount: 2,
      },
    ]);
  });

  it("omits summaryKey on the row when the wire message has none (LLM summary)", () => {
    const deps = makeDeps();
    deps.slotsRef.current.set("s1", { ...EMPTY_SLOT, streaming: true, streamFinished: false });
    const { handleMessage } = createPortHandlers(deps);
    handleMessage({
      type: "agent-done-task",
      sessionId: "s1",
      success: true,
      summary: "Found the price: $42",
      stepCount: 3,
    } as PortMessageToPanel);
    const [row] = deps.slotsRef.current.get("s1")!.messages;
    expect(row).not.toHaveProperty("summaryKey");
  });
});

describe("session-confirm-request", () => {
  it("appends a session-confirm DisplayMessage", () => {
    const deps = makeDeps();
    const { handleMessage } = createPortHandlers(deps);
    handleMessage({
      type: "session-confirm-request",
      sessionId: "s1",
      confirmationId: "sc1",
      kind: "drift-card",
      payload: { driftedOrigin: "https://x.com" },
    } as unknown as PortMessageToPanel);
    const slot = deps.slotsRef.current.get("s1")!;
    expect(slot.messages).toHaveLength(1);
    expect(slot.messages[0]).toMatchObject({
      role: "session-confirm",
      confirmationId: "sc1",
      kind: "drift-card",
    });
  });

  it("is idempotent on confirmationId", () => {
    const deps = makeDeps();
    const { handleMessage } = createPortHandlers(deps);
    const m = {
      type: "session-confirm-request",
      sessionId: "s1",
      confirmationId: "sc1",
      kind: "paused-resume",
      payload: {},
    } as PortMessageToPanel;
    handleMessage(m);
    handleMessage(m);
    expect(deps.slotsRef.current.get("s1")!.messages).toHaveLength(1);
  });
});

describe("session-toast", () => {
  it("sets toast on the addressed session's slot", () => {
    const deps = makeDeps();
    const { handleMessage } = createPortHandlers(deps);
    handleMessage({
      type: "session-toast",
      sessionId: "s1",
      level: "warn",
      text: "flood",
    } as PortMessageToPanel);
    expect(deps.slotsRef.current.get("s1")!.toast).toEqual({ level: "warn", text: "flood" });
  });
});

describe("makeDisconnectHandler", () => {
  it("no-op when streamFinished is true", () => {
    const deps = makeDeps();
    deps.slotsRef.current.set("s1", { ...EMPTY_SLOT, streamFinished: true });
    const { makeDisconnectHandler } = createPortHandlers(deps);
    makeDisconnectHandler("s1")();
    expect(deps.persistMessages).not.toHaveBeenCalled();
    expect(deps.slotsRef.current.get("s1")?.streaming).toBe(false);
  });

  it("flushes partial text and persists when streamFinished is false", () => {
    const deps = makeDeps();
    deps.slotsRef.current.set("s1", {
      ...EMPTY_SLOT,
      accumulated: "half",
      streaming: true,
      streamFinished: false,
    });
    const { makeDisconnectHandler } = createPortHandlers(deps);
    makeDisconnectHandler("s1")();
    const slot = deps.slotsRef.current.get("s1")!;
    expect(slot.messages).toEqual([{ role: "assistant", content: "half" }]);
    expect(slot.accumulated).toBe("");
    expect(slot.streaming).toBe(false);
    expect(slot.streamFinished).toBe(true);
    expect(deps.persistMessages).toHaveBeenCalledWith(
      "s1",
      [{ role: "assistant", content: "half" }],
    );
  });

  it("scopes to the captured sessionId only", () => {
    const deps = makeDeps();
    deps.slotsRef.current.set("s1", { ...EMPTY_SLOT, streaming: true, streamFinished: false });
    deps.slotsRef.current.set("s2", { ...EMPTY_SLOT, streaming: true, streamFinished: false });
    const { makeDisconnectHandler } = createPortHandlers(deps);
    makeDisconnectHandler("s1")();
    expect(deps.slotsRef.current.get("s2")?.streaming).toBe(true);
  });
});

describe("thinking-chunk", () => {
  it("accumulates thinking-chunk and attaches it on chat-done", async () => {
    const deps = makeDeps();
    deps.slotsRef.current.set("s1", {
      ...EMPTY_SLOT,
      streaming: true,
      streamFinished: false,
    });
    const { handleMessage } = createPortHandlers(deps);
    handleMessage({ type: "thinking-chunk", text: "reason ", sessionId: "s1" } as PortMessageToPanel);
    handleMessage({ type: "thinking-chunk", text: "more", sessionId: "s1" } as PortMessageToPanel);
    handleMessage({ type: "chat-chunk", text: "answer", sessionId: "s1" } as PortMessageToPanel);
    handleMessage({ type: "chat-done", sessionId: "s1" } as PortMessageToPanel);
    const slot = deps.slotsRef.current.get("s1")!;
    expect(slot.messages).toEqual([
      { role: "assistant", content: "answer", thinking: "reason more" },
    ]);
    expect(slot.streamingThinking).toBe("");
  });

  it("flushes a thinking-only assistant message before an agent-step", () => {
    const deps = makeDeps();
    deps.slotsRef.current.set("s1", {
      ...EMPTY_SLOT,
      streaming: true,
      streamFinished: false,
    });
    const { handleMessage } = createPortHandlers(deps);
    handleMessage({ type: "thinking-chunk", text: "deciding", sessionId: "s1" } as PortMessageToPanel);
    handleMessage({
      type: "agent-step",
      sessionId: "s1",
      stepIndex: 0,
      tool: "click",
      args: {},
      status: "pending",
    } as PortMessageToPanel);
    const slot = deps.slotsRef.current.get("s1")!;
    expect(slot.messages[0]).toEqual({ role: "assistant", content: "", thinking: "deciding" });
    expect(slot.messages[1]).toMatchObject({ role: "agent-step", tool: "click" });
  });
});

describe("agent-usage", () => {
  it("writes payload fields onto slot.usage for the matching sessionId", () => {
    const deps = makeDeps();
    const { handleMessage } = createPortHandlers(deps);
    handleMessage({
      type: "agent-usage",
      sessionId: "s1",
      lastInputTokens: 1200,
      lastOutputTokens: 80,
      totalInputTokens: 5200,
      totalOutputTokens: 320,
    } as PortMessageToPanel);
    expect(deps.slotsRef.current.get("s1")?.usage).toEqual({
      lastInputTokens: 1200,
      lastOutputTokens: 80,
      totalInputTokens: 5200,
      totalOutputTokens: 320,
    });
  });

  it("does not call persistMessages (no storage write from panel side)", () => {
    const deps = makeDeps();
    const { handleMessage } = createPortHandlers(deps);
    handleMessage({
      type: "agent-usage",
      sessionId: "s1",
      lastInputTokens: 100,
      lastOutputTokens: 5,
      totalInputTokens: 100,
      totalOutputTokens: 5,
    } as PortMessageToPanel);
    expect(deps.persistMessages).not.toHaveBeenCalled();
  });

  it("does not touch other sessions' slots", () => {
    const deps = makeDeps();
    deps.slotsRef.current.set("s2", {
      ...EMPTY_SLOT,
      usage: {
        totalInputTokens: 999,
        totalOutputTokens: 99,
        lastInputTokens: 99,
        lastOutputTokens: 9,
      },
    });
    const { handleMessage } = createPortHandlers(deps);
    handleMessage({
      type: "agent-usage",
      sessionId: "s1",
      lastInputTokens: 1,
      lastOutputTokens: 1,
      totalInputTokens: 1,
      totalOutputTokens: 1,
    } as PortMessageToPanel);
    expect(deps.slotsRef.current.get("s2")?.usage?.totalInputTokens).toBe(999);
  });

  it("replaces (does not merge) the slot.usage object — SW pre-summed totals are authoritative", () => {
    const deps = makeDeps();
    deps.slotsRef.current.set("s1", {
      ...EMPTY_SLOT,
      usage: {
        totalInputTokens: 9999,
        totalOutputTokens: 999,
        lastInputTokens: 500,
        lastOutputTokens: 30,
      },
    });
    const { handleMessage } = createPortHandlers(deps);
    handleMessage({
      type: "agent-usage",
      sessionId: "s1",
      lastInputTokens: 200,
      lastOutputTokens: 10,
      totalInputTokens: 10199,
      totalOutputTokens: 1009,
    } as PortMessageToPanel);
    expect(deps.slotsRef.current.get("s1")?.usage?.totalInputTokens).toBe(10199);
    expect(deps.slotsRef.current.get("s1")?.usage?.lastInputTokens).toBe(200);
  });

  it("passes through last-call cache counters when present, omits them otherwise", () => {
    const deps = makeDeps();
    const { handleMessage } = createPortHandlers(deps);
    handleMessage({
      type: "agent-usage",
      sessionId: "s1",
      lastInputTokens: 200,
      lastOutputTokens: 10,
      totalInputTokens: 10200,
      totalOutputTokens: 1010,
      lastCachedTokens: 800,
      lastPromptTotalTokens: 1000,
    } as PortMessageToPanel);
    expect(deps.slotsRef.current.get("s1")?.usage).toEqual({
      lastInputTokens: 200,
      lastOutputTokens: 10,
      totalInputTokens: 10200,
      totalOutputTokens: 1010,
      lastCachedTokens: 800,
      lastPromptTotalTokens: 1000,
    });

    handleMessage({
      type: "agent-usage",
      sessionId: "s1",
      lastInputTokens: 300,
      lastOutputTokens: 12,
      totalInputTokens: 10500,
      totalOutputTokens: 1022,
    } as PortMessageToPanel);
    const usage = deps.slotsRef.current.get("s1")?.usage;
    expect(usage).not.toHaveProperty("lastCachedTokens");
    expect(usage).not.toHaveProperty("lastPromptTotalTokens");
  });
});

describe("file-output", () => {
  it("pushes a file-output DisplayMessage into the slot's messages", () => {
    const deps = makeDeps();
    const { handleMessage } = createPortHandlers(deps);
    handleMessage({
      type: "file-output",
      sessionId: "s1",
      artifactId: "artifact-1",
      filename: "report.pdf",
      mime: "application/pdf",
      size: 12345,
    } as PortMessageToPanel);
    const slot = deps.slotsRef.current.get("s1")!;
    expect(slot.messages).toHaveLength(1);
    expect(slot.messages[0]).toMatchObject({
      role: "file-output",
      artifactId: "artifact-1",
      filename: "report.pdf",
      mime: "application/pdf",
      size: 12345,
    });
  });

  it("does NOT push a duplicate card for the same artifactId", () => {
    const deps = makeDeps();
    const { handleMessage } = createPortHandlers(deps);
    const msg = {
      type: "file-output",
      sessionId: "s1",
      artifactId: "artifact-1",
      filename: "report.pdf",
      mime: "application/pdf",
      size: 12345,
    } as PortMessageToPanel;
    handleMessage(msg);
    handleMessage(msg);
    expect(deps.slotsRef.current.get("s1")!.messages).toHaveLength(1);
  });
});

describe("chat-ratelimit-wait（RPM 限流等待）", () => {
  it("设置 ratelimitResumeAt", () => {
    const deps = makeDeps();
    const { handleMessage } = createPortHandlers(deps);
    handleMessage({ type: "chat-ratelimit-wait", resumeAt: 999, sessionId: "s1" } as PortMessageToPanel);
    expect(deps.slotsRef.current.get("s1")?.ratelimitResumeAt).toBe(999);
  });

  it("chat-chunk / thinking-chunk / agent-step / chat-error / chat-done 均清除", () => {
    const deps = makeDeps();
    const { handleMessage } = createPortHandlers(deps);
    const clearers: PortMessageToPanel[] = [
      { type: "chat-chunk", text: "x", sessionId: "s1" } as PortMessageToPanel,
      { type: "thinking-chunk", text: "x", sessionId: "s1" } as PortMessageToPanel,
      { type: "chat-done", sessionId: "s1" } as PortMessageToPanel,
      { type: "chat-error", error: "e", sessionId: "s1" } as PortMessageToPanel,
      {
        type: "agent-step",
        sessionId: "s1",
        stepIndex: 0,
        tool: "click",
        args: {},
        status: "pending",
      } as PortMessageToPanel,
      {
        type: "agent-done-task",
        sessionId: "s1",
        success: true,
        summary: "ok",
        stepCount: 1,
      } as PortMessageToPanel,
    ];
    for (const msg of clearers) {
      handleMessage({ type: "chat-ratelimit-wait", resumeAt: 999, sessionId: "s1" } as PortMessageToPanel);
      handleMessage(msg);
      expect(deps.slotsRef.current.get("s1")?.ratelimitResumeAt).toBeNull();
    }
  });
});

describe("file-output-result", () => {
  beforeEach(() => {
    _clearPendingForTests();
  });

  it("resolves a registered pending download promise with the correct status", async () => {
    const deps = makeDeps();
    const { handleMessage } = createPortHandlers(deps);
    const promise = new Promise<{ status: "ok" | "expired" | "error" }>((resolve) => {
      registerDownload("artifact-2", resolve);
    });
    handleMessage({
      type: "file-output-result",
      sessionId: "s1",
      artifactId: "artifact-2",
      status: "ok",
    } as PortMessageToPanel);
    const result = await promise;
    expect(result.status).toBe("ok");
  });

  it("resolves with 'expired' status when the SW reports the artifact was evicted", async () => {
    const deps = makeDeps();
    const { handleMessage } = createPortHandlers(deps);
    const promise = new Promise<{ status: "ok" | "expired" | "error" }>((resolve) => {
      registerDownload("artifact-3", resolve);
    });
    handleMessage({
      type: "file-output-result",
      sessionId: "s1",
      artifactId: "artifact-3",
      status: "expired",
    } as PortMessageToPanel);
    const result = await promise;
    expect(result.status).toBe("expired");
  });

  it("is a no-op when no pending download is registered for the artifactId", () => {
    const deps = makeDeps();
    const { handleMessage } = createPortHandlers(deps);
    // Should not throw even when nothing is registered
    expect(() =>
      handleMessage({
        type: "file-output-result",
        sessionId: "s1",
        artifactId: "nonexistent",
        status: "ok",
      } as PortMessageToPanel),
    ).not.toThrow();
  });
});
