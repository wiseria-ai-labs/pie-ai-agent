import { describe, expect, it } from "vitest";
import { buildRetryChatMessages, dropRetriedFailure } from "./retry";
import type { DisplayMessage } from "@/types";

describe("buildRetryChatMessages (#500)", () => {
  it("replays the single user message on step-1 failure (stripping agent-summary)", () => {
    const msgs: DisplayMessage[] = [
      { role: "user", content: "find top posts" },
      { role: "agent-summary", success: false, summary: "LLM stream error: 503", stepCount: 1 },
    ];
    expect(buildRetryChatMessages(msgs)).toEqual([
      { role: "user", content: "find top posts" },
    ]);
  });

  it("drops a partial assistant bubble flushed by an interrupted stream after the last user turn", () => {
    const msgs: DisplayMessage[] = [
      { role: "user", content: "turn 1" },
      { role: "assistant", content: "answer 1" },
      { role: "user", content: "turn 2" },
      { role: "assistant", content: "partial stream before disconnect..." },
      { role: "agent-summary", success: false, summary: "LLM stream error: reset", stepCount: 1 },
    ];
    expect(buildRetryChatMessages(msgs)).toEqual([
      { role: "user", content: "turn 1" },
      { role: "assistant", content: "answer 1" },
      { role: "user", content: "turn 2" },
    ]);
  });

  it("uses expandedForLLM and carries attachments on the final user turn only", () => {
    const img1 = {
      kind: "image_placeholder" as const,
      id: "old",
      mediaType: "image/jpeg" as const,
      width: 10,
      height: 10,
    };
    const img2 = {
      kind: "image" as const,
      id: "fresh",
      mediaType: "image/jpeg" as const,
      data: "AAAA",
      width: 100,
      height: 80,
      byteLength: 3,
    };
    const msgs: DisplayMessage[] = [
      { role: "user", content: "first", attachments: [img1] },
      { role: "assistant", content: "ok" },
      { role: "user", content: "/skill hi", expandedForLLM: "expanded prompt", attachments: [img2] },
    ];
    expect(buildRetryChatMessages(msgs)).toEqual([
      { role: "user", content: "first" },
      { role: "assistant", content: "ok" },
      { role: "user", content: "expanded prompt", attachments: [img2] },
    ]);
  });

  it("excludes unconsumed mid-task instructions so SW drainPending does not duplicate them", () => {
    const msgs: DisplayMessage[] = [
      { role: "user", content: "original task" },
      { role: "user", content: "queued addition", id: "q-1" },
    ];
    expect(buildRetryChatMessages(msgs, new Set(["q-1"]))).toEqual([
      { role: "user", content: "original task" },
    ]);
  });
});

describe("dropRetriedFailure (#500)", () => {
  const fail: DisplayMessage = { role: "agent-summary", success: false, summary: "LLM stream error: 503", stepCount: 1 };

  it("drops the failed summary being retried, keeping queued instructions after it", () => {
    const queued: DisplayMessage = { role: "user", content: "also do X", id: "q1" };
    const msgs: DisplayMessage[] = [{ role: "user", content: "go" }, fail, queued];
    expect(dropRetriedFailure(msgs, new Set(["q1"]))).toEqual([{ role: "user", content: "go" }, queued]);
  });

  it("leaves older failures and successful summaries alone", () => {
    const older: DisplayMessage[] = [{ role: "user", content: "a" }, fail, { role: "user", content: "b" }];
    expect(dropRetriedFailure(older)).toBe(older);
    const ok: DisplayMessage[] = [{ role: "user", content: "a" }, { ...fail, success: true } as DisplayMessage];
    expect(dropRetriedFailure(ok)).toBe(ok);
  });
});
